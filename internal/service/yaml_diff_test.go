package service

import (
	"strings"
	"testing"
)

// 行级 LCS diff 的确定性与 unidiff 格式契约测试。

func diffTwo(a, b string, context int) string {
	diff, _, _, _ := lineDiff(a, b, "rev 1", "rev 2", context)
	return diff
}

// ① 无差异 → diff 为空串、统计为零
func TestLineDiff_Identical(t *testing.T) {
	text := "Name: t\nNodes:\n  A:\n    name: a\n"
	diff, added, removed, truncated := lineDiff(text, text, "rev 1", "rev 2", 3)
	if diff != "" {
		t.Fatalf("identical content should produce empty diff, got:\n%s", diff)
	}
	if added != 0 || removed != 0 || truncated {
		t.Fatalf("identical content: added=%d removed=%d truncated=%v", added, removed, truncated)
	}
}

// ② 纯插入（开头）：hunk 头 @@ -0,0 +1,N @@（unidiff 空范围约定）
func TestLineDiff_PureInsertAtStart(t *testing.T) {
	diff := diffTwo("", "a\nb\nc\n", 0)
	want := "--- rev 1\n+++ rev 2\n@@ -0,0 +1,3 @@\n+a\n+b\n+c\n"
	if diff != want {
		t.Fatalf("got:\n%s\nwant:\n%s", diff, want)
	}
}

// ③ 纯删除（全部）：hunk 头 @@ -1,N +0,0 @@
func TestLineDiff_PureDelete(t *testing.T) {
	diff := diffTwo("a\nb\n", "", 0)
	want := "--- rev 1\n+++ rev 2\n@@ -1,2 +0,0 @@\n-a\n-b\n"
	if diff != want {
		t.Fatalf("got:\n%s\nwant:\n%s", diff, want)
	}
}

// ④ 修改 + 上下文：hunk 头与 +/-/前缀行
func TestLineDiff_ModifyWithContext(t *testing.T) {
	from := "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n"
	to := strings.Replace(from, "l5", "L5", 1)
	diff := diffTwo(from, to, 1)
	lines := strings.Split(strings.TrimSuffix(diff, "\n"), "\n")
	if lines[0] != "--- rev 1" || lines[1] != "+++ rev 2" {
		t.Fatalf("file headers wrong: %q / %q", lines[0], lines[1])
	}
	if lines[2] != "@@ -4,3 +4,3 @@" {
		t.Fatalf("hunk header = %q, want @@ -4,3 +4,3 @@", lines[2])
	}
	if lines[3] != " l4" || lines[4] != "-l5" || lines[5] != "+L5" || lines[6] != " l6" {
		t.Fatalf("hunk body wrong: %v", lines[3:7])
	}
	// 统计
	_, added, removed, _ := lineDiff(from, to, "a", "b", 1)
	if added != 1 || removed != 1 {
		t.Fatalf("stat added=%d removed=%d, want 1/1", added, removed)
	}
}

// ⑤ 相距较远（> 2*context）的两处修改 → 两个独立 hunk
func TestLineDiff_TwoHunks(t *testing.T) {
	var sb strings.Builder
	for i := 1; i <= 20; i++ {
		sb.WriteString("line" + itoa(i) + "\n")
	}
	from := sb.String()
	to := strings.Replace(from, "line2", "CHANGED2", 1)
	to = strings.Replace(to, "line19", "CHANGED19", 1)
	diff := diffTwo(from, to, 3)
	if got := countHunks(diff); got != 2 {
		t.Fatalf("want 2 hunks, got %d:\n%s", got, diff)
	}
}

// ⑥ 相邻修改（间隔 ≤ 2*context）→ 合并为一个 hunk
func TestLineDiff_MergedHunk(t *testing.T) {
	from := "a\nb\nc\nd\ne\nf\ng\n"
	to := strings.Replace(strings.Replace(from, "b", "B", 1), "f", "F", 1)
	diff := diffTwo(from, to, 3)
	if got := countHunks(diff); got != 1 {
		t.Fatalf("close changes should merge into 1 hunk, got %d:\n%s", got, diff)
	}
}

// ⑦ 确定性：同一输入多次计算输出逐字节一致（含 2000 行规模）
func TestLineDiff_Deterministic(t *testing.T) {
	from := strings.Repeat("row\n", 1500)
	to := strings.Repeat("row\n", 1500) + "tail\n"
	first := diffTwo(from, to, 3)
	for i := 0; i < 5; i++ {
		if again := diffTwo(from, to, 3); again != first {
			t.Fatalf("diff not deterministic (run %d)", i)
		}
	}
}

// ⑧ 截断：任一侧行数 > 2000 → diff 空串 + truncated=true，统计仍计算
func TestLineDiff_Truncated(t *testing.T) {
	from := strings.Repeat("row\n", 2500)
	to := strings.Repeat("row\n", 2500) + "extra\n"
	diff, added, removed, truncated := lineDiff(from, to, "a", "b", 3)
	if diff != "" || !truncated {
		t.Fatalf("large diff should be truncated, got truncated=%v diff=%d bytes", truncated, len(diff))
	}
	if added != 1 || removed != 0 {
		t.Fatalf("truncated stat added=%d removed=%d, want 1/0", added, removed)
	}
}

// ⑨ 上下文钳制：context > 10 按上限、负值按 0
func TestLineDiff_ContextClamp(t *testing.T) {
	from, to := "a\nb\n", "a\nB\n"
	d0 := diffTwo(from, to, -5)
	dHi := diffTwo(from, to, 100)
	if d0 != diffTwo(from, to, 0) {
		t.Fatalf("negative context should clamp to 0")
	}
	if dHi != diffTwo(from, to, 10) {
		t.Fatalf("context > 10 should clamp to 10")
	}
}

// ⑩ 行级多重集退化统计（超 DP 预算路径）：统计口径正确
func TestMultisetStat(t *testing.T) {
	a := []string{"x", "y", "z", "x"}
	b := []string{"x", "w", "x"}
	added, removed := multisetStat(a, b)
	if added != 1 || removed != 2 { // common = {x, x}；b 独有 w，a 独有 y,z
		t.Fatalf("multisetStat = %d/%d, want 1/2", added, removed)
	}
}

// countHunks 统计 unidiff 的 hunk 数（@@ 开头的行）
func countHunks(diff string) int {
	n := 0
	for _, line := range strings.Split(diff, "\n") {
		if strings.HasPrefix(line, "@@ ") {
			n++
		}
	}
	return n
}

// itoa 避免 strconv 导入噪音（测试内专用）
func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var buf [20]byte
	pos := len(buf)
	for i > 0 {
		pos--
		buf[pos] = byte('0' + i%10)
		i /= 10
	}
	return string(buf[pos:])
}
