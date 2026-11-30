package cli

import (
	"strings"
	"testing"
)

// splitGraph 把多行 mermaid 图拆成行列表（模拟 add-node 的处理入口）
func splitGraph(g string) []string {
	return strings.Split(strings.TrimRight(g, "\n"), "\n")
}

func TestParseEdgeLineTerminal(t *testing.T) {
	cases := []struct {
		line   string
		source string
		target string
		ok     bool
	}{
		{"    [*] --> A", "[*]", "A", true},
		{"    A --> [*]", "A", "[*]", true},
		{"    A --> B: label", "A", "B", true},
		{"    stateDiagram-v2", "", "", false},
	}
	for _, c := range cases {
		e, ok := parseEdgeLine(c.line)
		if ok != c.ok {
			t.Fatalf("parseEdgeLine(%q) ok=%v, want %v", c.line, ok, c.ok)
		}
		if ok && (e.source != c.source || e.target != c.target) {
			t.Fatalf("parseEdgeLine(%q) = (%q,%q), want (%q,%q)", c.line, e.source, e.target, c.source, c.target)
		}
	}
}

func TestRewireAfterGraph(t *testing.T) {
	cases := []struct {
		name     string
		graph    string
		after    string
		id       string
		want     []string // 期望图中出现的边（去除头行后逐条比对集合）
		notWant  []string // 期望图中不出现的边
		wantWarn bool
	}{
		{
			// 情形 a：锚点连终态 → 终态边改挂新节点
			name:  "terminal edge moved to new node",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> [*]",
			after: "A", id: "B",
			want:     []string{"[*] --> A", "A --> B", "B --> [*]"},
			notWant:  []string{"A --> [*]"},
			wantWarn: false,
		},
		{
			// 情形 b：锚点是链尾（无出边）但图中有终态 → 补 N --> [*]
			name:  "tail node gets terminal edge",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> B\n    A --> [*]",
			after: "B", id: "C",
			want:     []string{"[*] --> A", "A --> B", "A --> [*]", "B --> C", "C --> [*]"},
			notWant:  []string{},
			wantWarn: false,
		},
		{
			// 情形 c：锚点有真实出边 → 原边不动，只加 after --> N
			name:  "real outgoing edge untouched",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> B\n    B --> D\n    D --> [*]",
			after: "B", id: "E",
			want:     []string{"[*] --> A", "A --> B", "B --> D", "B --> E", "D --> [*]"},
			notWant:  []string{"E --> [*]", "E --> D"},
			wantWarn: false,
		},
		{
			// 幂等：after --> N 与 N --> [*] 已存在时不重复添加
			name:  "idempotent when edges exist",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> B\n    B --> [*]",
			after: "A", id: "B",
			want:     []string{"[*] --> A", "A --> B", "B --> [*]"},
			notWant:  []string{},
			wantWarn: false,
		},
		{
			// 情形 b（任务书原样）：图 [*]-->A, A-->B，after=B → 补 B-->C, C-->[*]
			name:  "tail node with initial state only",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> B",
			after: "B", id: "C",
			want:     []string{"[*] --> A", "A --> B", "B --> C", "C --> [*]"},
			notWant:  []string{},
			wantWarn: false,
		},
		{
			// 图中完全无终态标记 → 警告仍应触发，只追加单边
			name:  "warn when truly no outgoing and no terminal",
			graph: "stateDiagram-v2\n    X --> A",
			after: "A", id: "B",
			want:     []string{"X --> A", "A --> B"},
			notWant:  []string{"B --> [*]"},
			wantWarn: true,
		},
		{
			// 锚点同时有终态边与真实出边：终态边被接管，真实边保留
			name:  "terminal plus real outgoing",
			graph: "stateDiagram-v2\n    [*] --> A\n    A --> D\n    A --> [*]\n    D --> [*]",
			after: "A", id: "N",
			want:     []string{"[*] --> A", "A --> D", "A --> N", "N --> [*]", "D --> [*]"},
			notWant:  []string{"A --> [*]"},
			wantWarn: false,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			lines := splitGraph(c.graph)
			indent := graphIndent(lines)
			out, warn := rewireAfterGraph(lines, indent, c.after, c.id)
			if warn != c.wantWarn {
				t.Fatalf("warn=%v, want %v", warn, c.wantWarn)
			}
			// 提取输出中的边集合
			got := map[string]bool{}
			for _, l := range out {
				if e, ok := parseEdgeLine(l); ok {
					got[e.source+" -->"+e.target] = true
				}
			}
			for _, w := range c.want {
				key := strings.ReplaceAll(w, " --> ", " -->")
				if !got[key] {
					t.Errorf("missing edge %q in output:\n%s", w, strings.Join(out, "\n"))
				}
			}
			for _, nw := range c.notWant {
				key := strings.ReplaceAll(nw, " --> ", " -->")
				if got[key] {
					t.Errorf("unexpected edge %q in output:\n%s", nw, strings.Join(out, "\n"))
				}
			}
			// 幂等情形校验无重复行
			seen := map[string]int{}
			for _, l := range out {
				seen[strings.TrimSpace(l)]++
				if seen[strings.TrimSpace(l)] > 1 {
					t.Errorf("duplicate line %q in output:\n%s", l, strings.Join(out, "\n"))
				}
			}
		})
	}
}

// TestRewireAfterGraphIndent 验证新增边沿用原图缩进风格
func TestRewireAfterGraphIndent(t *testing.T) {
	graph := "stateDiagram-v2\n\t[*] --> A\n\tA --> [*]"
	lines := splitGraph(graph)
	out, _ := rewireAfterGraph(lines, graphIndent(lines), "A", "B")
	var ab, bterm string
	for _, l := range out {
		if strings.Contains(l, "A --> B") {
			ab = l
		}
		if strings.Contains(l, "B --> [*]") {
			bterm = l
		}
	}
	if ab != "\tA --> B" || bterm != "\tB --> [*]" {
		t.Fatalf("indent not preserved:\n%s", strings.Join(out, "\n"))
	}
}
