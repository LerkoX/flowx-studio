package service

import (
	"fmt"
	"strconv"
	"strings"
)

// 行级 LCS diff：输入两段文本，产出 unidiff 文本与增删行统计。
// 快照本身就是整文件文本，行级足够；不做 YAML 语义/结构 diff。
// 纯序列算法（无 map 参与匹配），相同输入 100% 确定性输出。

const (
	// diffDefaultContext unidiff 默认上下文行数
	diffDefaultContext = 3
	// diffMaxContext 上下文行数上限（0~10）
	diffMaxContext = 10
	// diffMaxTextLines 任一侧行数超过该值时不再产出 diff 文本（truncated 降级，
	// diffStat 仍计算——超过 DP 预算时退化为多重集统计）
	diffMaxTextLines = 2000
	// diffMaxDPCells LCS DP 表格子数预算（int32 ≈ 40MB）。超出后 diffStat 退化为
	// 多重集交集统计（确定性、O(n) 内存），不再跑精确 LCS。
	diffMaxDPCells = 10_000_000
)

// diffOpKind diff 操作类型
type diffOpKind int

const (
	opEqual  diffOpKind = iota
	opDelete            // a 侧独有行
	opInsert            // b 侧独有行
)

// diffOp 单个差异操作：equal/delete/insert 均携带两侧坐标——
// delete 的 bIdx 是删除点（B 侧当前位置），insert 的 aIdx 是插入点（A 侧当前位置），
// 供纯插入/纯删除 hunk 的 unidiff 空范围锚定使用
type diffOp struct {
	kind diffOpKind
	aIdx int
	bIdx int
}

// splitLines 按行切分文本（\n 分隔）。结尾换行产生的尾部空串丢弃——
// "a\n" 与 "a" 视为同一行集合（快照由 yaml.Marshal 产出，恒以换行结尾）。
func splitLines(text string) []string {
	lines := strings.Split(text, "\n")
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}
	return lines
}

// diffLines 计算两侧行序列的操作列表（LCS）。
// 先裁掉公共前缀/后缀缩小 DP 规模；中段规模超预算时退化为
// 「先全删后全插」的保守操作列表（统计仍正确，只是不再对齐公共行）。
func diffLines(a, b []string) []diffOp {
	// 公共前缀
	prefix := 0
	for prefix < len(a) && prefix < len(b) && a[prefix] == b[prefix] {
		prefix++
	}
	// 公共后缀（不与前缀重叠）
	suffix := 0
	for suffix < len(a)-prefix && suffix < len(b)-prefix &&
		a[len(a)-1-suffix] == b[len(b)-1-suffix] {
		suffix++
	}

	var ops []diffOp
	for i := 0; i < prefix; i++ {
		ops = append(ops, diffOp{kind: opEqual, aIdx: i, bIdx: i})
	}

	aMid := a[prefix : len(a)-suffix]
	bMid := b[prefix : len(b)-suffix]

	midOps := diffMiddle(aMid, bMid)
	for _, op := range midOps {
		op.aIdx += prefix
		op.bIdx += prefix
		ops = append(ops, op)
	}

	base := len(a) - suffix
	for i := 0; i < suffix; i++ {
		ops = append(ops, diffOp{kind: opEqual, aIdx: base + i, bIdx: base + i})
	}
	return ops
}

// diffMiddle 对裁剪后的中段计算操作列表
func diffMiddle(a, b []string) []diffOp {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	if len(a) == 0 {
		ops := make([]diffOp, 0, len(b))
		for j := range b {
			ops = append(ops, diffOp{kind: opInsert, aIdx: 0, bIdx: j})
		}
		return ops
	}
	if len(b) == 0 {
		ops := make([]diffOp, 0, len(a))
		for i := range a {
			ops = append(ops, diffOp{kind: opDelete, aIdx: i, bIdx: 0})
		}
		return ops
	}
	if len(a)*len(b) > diffMaxDPCells {
		// 规模超预算：不跑精确 LCS，退化为先删后插（确定性，O(n) 内存）
		ops := make([]diffOp, 0, len(a)+len(b))
		for i := range a {
			ops = append(ops, diffOp{kind: opDelete, aIdx: i, bIdx: 0})
		}
		for j := range b {
			ops = append(ops, diffOp{kind: opInsert, aIdx: len(a), bIdx: j})
		}
		return ops
	}
	return lcsOps(a, b)
}

// lcsOps 经典 LCS DP + 回溯，产出中段对齐的操作列表。
// 调用方保证 len(a)*len(b) ≤ diffMaxDPCells。
func lcsOps(a, b []string) []diffOp {
	n, m := len(a), len(b)
	// lcs[i][j] = a[i:] 与 b[j:] 的 LCS 长度（滚动两行即可，但回溯需要全表；
	// 规模受 diffMaxDPCells 预算约束，int32 全表内存可控）
	table := make([]int32, (n+1)*(m+1))
	width := m + 1
	idx := func(i, j int) int { return i*width + j }
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				table[idx(i, j)] = table[idx(i+1, j+1)] + 1
			} else if table[idx(i+1, j)] >= table[idx(i, j+1)] {
				table[idx(i, j)] = table[idx(i+1, j)]
			} else {
				table[idx(i, j)] = table[idx(i, j+1)]
			}
		}
	}

	ops := make([]diffOp, 0, n+m)
	i, j := 0, 0
	for i < n && j < m {
		switch {
		case a[i] == b[j]:
			ops = append(ops, diffOp{kind: opEqual, aIdx: i, bIdx: j})
			i++
			j++
		case table[idx(i+1, j)] >= table[idx(i, j+1)]:
			ops = append(ops, diffOp{kind: opDelete, aIdx: i, bIdx: j})
			i++
		default:
			ops = append(ops, diffOp{kind: opInsert, aIdx: i, bIdx: j})
			j++
		}
	}
	for ; i < n; i++ {
		ops = append(ops, diffOp{kind: opDelete, aIdx: i, bIdx: m})
	}
	for ; j < m; j++ {
		ops = append(ops, diffOp{kind: opInsert, aIdx: n, bIdx: j})
	}
	return ops
}

// diffStatOf 操作列表 → 增删行统计
func diffStatOf(ops []diffOp) (added, removed int) {
	for _, op := range ops {
		switch op.kind {
		case opInsert:
			added++
		case opDelete:
			removed++
		}
	}
	return added, removed
}

// multisetStat 退化统计：按行多重集交集估算增删行数（确定性，O(n) 内存）。
// 用于超出 LCS 预算的大文件——只保证统计意义正确，不再对齐具体行。
func multisetStat(a, b []string) (added, removed int) {
	counts := make(map[string]int, len(b))
	for _, l := range b {
		counts[l]++
	}
	common := 0
	for _, l := range a {
		if counts[l] > 0 {
			counts[l]--
			common++
		}
	}
	return len(b) - common, len(a) - common
}

// formatUnifiedRange unidiff hunk 头的单侧范围。
// start 0-based 含头，stop 0-based 排他；空范围起始行回退一行（unidiff 约定）。
func formatUnifiedRange(start, stop int) string {
	beginning := start + 1
	length := stop - start
	if length == 0 {
		beginning--
	}
	return strconv.Itoa(beginning) + "," + strconv.Itoa(length)
}

// unifiedDiff 由操作列表产出 unidiff 文本。
// fromLabel/toLabel 为 ---/+++ 文件头标签；无差异时返回空串。
// context 为上下文行数（0~diffMaxContext，超出按上限截断）。
func unifiedDiff(a, b []string, ops []diffOp, fromLabel, toLabel string, context int) string {
	if context < 0 {
		context = 0
	}
	if context > diffMaxContext {
		context = diffMaxContext
	}

	// 变更 op 的下标序列
	var changeIdxs []int
	for k, op := range ops {
		if op.kind != opEqual {
			changeIdxs = append(changeIdxs, k)
		}
	}
	if len(changeIdxs) == 0 {
		return ""
	}

	// 变更点按 context 扩展并合并相邻组（间隔 ≤ 2*context 时共享上下文）
	type hunk struct{ lo, hi int } // op 下标范围 [lo, hi)
	var hunks []hunk
	for _, ci := range changeIdxs {
		lo := ci - context
		if lo < 0 {
			lo = 0
		}
		hi := ci + context + 1
		if hi > len(ops) {
			hi = len(ops)
		}
		if n := len(hunks); n > 0 && lo <= hunks[n-1].hi {
			if hi > hunks[n-1].hi {
				hunks[n-1].hi = hi
			}
			continue
		}
		hunks = append(hunks, hunk{lo, hi})
	}

	var sb strings.Builder
	sb.WriteString("--- " + fromLabel + "\n")
	sb.WriteString("+++ " + toLabel + "\n")
	for _, h := range hunks {
		// hunk 内 A/B 侧行范围
		aStart, aStop := -1, -1
		bStart, bStop := -1, -1
		for k := h.lo; k < h.hi; k++ {
			op := ops[k]
			if op.kind != opInsert && aStart < 0 {
				aStart = op.aIdx
			}
			if op.kind != opInsert {
				aStop = op.aIdx + 1
			}
			if op.kind != opDelete && bStart < 0 {
				bStart = op.bIdx
			}
			if op.kind != opDelete {
				bStop = op.bIdx + 1
			}
		}
		if aStart < 0 { // 纯插入 hunk：A 侧空范围锚定在插入点
			aStart, aStop = ops[h.lo].aIdx, ops[h.lo].aIdx
		}
		if bStart < 0 { // 纯删除 hunk：B 侧空范围锚定在删除点
			bStart, bStop = ops[h.lo].bIdx, ops[h.lo].bIdx
		}
		sb.WriteString(fmt.Sprintf("@@ -%s +%s @@\n",
			formatUnifiedRange(aStart, aStop), formatUnifiedRange(bStart, bStop)))
		for k := h.lo; k < h.hi; k++ {
			switch ops[k].kind {
			case opEqual:
				sb.WriteString(" " + a[ops[k].aIdx] + "\n")
			case opDelete:
				sb.WriteString("-" + a[ops[k].aIdx] + "\n")
			case opInsert:
				sb.WriteString("+" + b[ops[k].bIdx] + "\n")
			}
		}
	}
	return sb.String()
}

// lineDiff 高层入口：两段文本 → (unidiff 文本, 增/删行数, 是否截断)。
// 任一侧行数超过 diffMaxTextLines 时 diff 文本返回空串且 truncated=true
// （diffStat 仍计算；超 DP 预算时统计退化为多重集口径）。
func lineDiff(fromText, toText, fromLabel, toLabel string, context int) (string, int, int, bool) {
	a := splitLines(fromText)
	b := splitLines(toText)
	truncated := len(a) > diffMaxTextLines || len(b) > diffMaxTextLines
	var ops []diffOp
	var added, removed int
	if truncated {
		if len(a)*len(b) > diffMaxDPCells {
			added, removed = multisetStat(a, b)
		} else {
			added, removed = diffStatOf(diffLines(a, b))
		}
		return "", added, removed, true
	}
	ops = diffLines(a, b)
	added, removed = diffStatOf(ops)
	return unifiedDiff(a, b, ops, fromLabel, toLabel, context), added, removed, false
}
