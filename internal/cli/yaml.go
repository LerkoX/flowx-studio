package cli

import (
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// yaml 命令组：流水线模板 / 执行快照 YAML 的本地结构化读写。
// 纯文件操作，不访问 server；面向长 YAML 的局部编辑场景——
// 查询只输出相关片段，修改按结构操作（节点/边），避免全量 YAML 进出上下文。
// 注意：写操作整体重新编码（map 键按字母序、注释丢失），语义无影响。

// NewYAMLCmd YAML 结构化读写命令组
func NewYAMLCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "yaml",
		Short: "Structurally read/edit a workflow or execution snapshot YAML file (local, no server)",
	}
	cmd.AddCommand(
		newYAMLGraphCmd(),
		newYAMLNodesCmd(),
		newYAMLGetCmd(),
		newYAMLAddNodeCmd(),
		newYAMLAddEdgeCmd(),
		newYAMLRemoveEdgeCmd(),
	)
	return cmd
}

// ---------- 文件读写与结构访问 ----------

func loadYAMLFile(path string) (map[string]interface{}, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("failed to read %s: %w", path, err)
	}
	var doc map[string]interface{}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("failed to parse %s: %w", path, err)
	}
	if doc == nil {
		return nil, fmt.Errorf("%s is empty", path)
	}
	return doc, nil
}

func saveYAMLFile(path string, doc map[string]interface{}) error {
	out, err := yaml.Marshal(doc)
	if err != nil {
		return fmt.Errorf("failed to encode YAML: %w", err)
	}
	if err := os.WriteFile(path, out, 0644); err != nil {
		return fmt.Errorf("failed to write %s: %w", path, err)
	}
	return nil
}

func nodesSection(doc map[string]interface{}) (map[string]interface{}, error) {
	nodes, _ := doc["Nodes"].(map[string]interface{})
	if len(nodes) == 0 {
		return nil, fmt.Errorf("YAML has no (or empty) Nodes section")
	}
	return nodes, nil
}

func graphText(doc map[string]interface{}) (string, error) {
	g, _ := doc["Graph"].(string)
	if strings.TrimSpace(g) == "" {
		return "", fmt.Errorf("YAML has no (or empty) Graph section")
	}
	return g, nil
}

// ---------- Graph（mermaid）行级编辑 ----------

// graphEdge 解析一行 mermaid 迁移：source/target/label（: 后缀原样保留，含前导空格与条件）
type graphEdge struct {
	source string
	target string
	suffix string // ": label" 部分（含冒号），无则为空
}

// parseEdgeLine 解析缩进的 mermaid 行；非迁移行（如 stateDiagram-v2 头、
// flowchart 的 subgraph/end 行）返回 false。
// 同时兼容两种边语法：
//   stateDiagram: A --> B: label
//   flowchart:    A[文本] -->|label| B
func parseEdgeLine(line string) (graphEdge, bool) {
	trimmed := strings.TrimSpace(line)
	idx := strings.Index(trimmed, "-->")
	if idx < 0 {
		return graphEdge{}, false
	}
	source := stripNodeID(strings.TrimSpace(trimmed[:idx]))
	rest := strings.TrimSpace(trimmed[idx+3:])
	// flowchart 管道标签：-->|label| B，标签剥离后丢弃（add-edge 重写时不保留）
	if strings.HasPrefix(rest, "|") {
		if end := strings.Index(rest[1:], "|"); end >= 0 {
			rest = strings.TrimSpace(rest[1+end+1:])
		}
	}
	target := rest
	suffix := ""
	// 目标节点 ID 到冒号（label）或行尾为止
	if ci := strings.Index(rest, ":"); ci >= 0 {
		target = strings.TrimSpace(rest[:ci])
		suffix = rest[ci:]
	}
	target = stripNodeID(target)
	if source == "" || target == "" {
		return graphEdge{}, false
	}
	return graphEdge{source: source, target: target, suffix: suffix}, true
}

// terminalStateID 是 mermaid 终态标记（初态/终态同形）
const terminalStateID = "[*]"

// stripNodeID 同 stripInlineNodeDef，但保留终态标记 [*]
// （stripInlineNodeDef 会把 "[*]" 在 '[' 处截断成空串，导致终态边不被识别）
func stripNodeID(id string) string {
	if strings.TrimSpace(id) == terminalStateID {
		return terminalStateID
	}
	return stripInlineNodeDef(id)
}

// stripInlineNodeDef 去掉 flowchart 行内节点定义的括号部分：A[文本] → A
func stripInlineNodeDef(id string) string {
	if bi := strings.IndexAny(id, "[({"); bi >= 0 {
		return strings.TrimSpace(id[:bi])
	}
	return id
}

// graphIndent 取首条迁移行的前导缩进，新增边保持同风格
func graphIndent(lines []string) string {
	for _, l := range lines {
		if _, ok := parseEdgeLine(l); ok {
			return l[:len(l)-len(strings.TrimLeft(l, " \t"))]
		}
	}
	return "  "
}

// rewireAfterGraph 实现 add-node --after 的图接线规则：
//
//	a. 锚点有指向终态 [*] 的出边 → 删除该边，新增 after --> id 与 id --> [*]；
//	b. 锚点无任何出边、且图中存在 [*] → 新增 after --> id 与 id --> [*]；
//	c. 锚点有其他真实出边（非终态）→ 原边保持不动，只追加 after --> id；
//	d. 幂等：目标边已存在时不重复添加。
//
// 返回新行列表与 warnNoOutgoing（锚点无出边且图中无终态，仅追加了单边）。
func rewireAfterGraph(lines []string, indent, after, id string) ([]string, bool) {
	var out []string
	hasTerminalEdge := false // after --> [*]
	hasRealOutgoing := false // after --> 非终态节点
	graphHasTerminal := false
	edgeAfterToNew := false
	edgeNewToTerminal := false
	for _, l := range lines {
		e, ok := parseEdgeLine(l)
		if ok {
			if e.source == terminalStateID || e.target == terminalStateID {
				graphHasTerminal = true
			}
			switch {
			case e.source == after && e.target == id:
				edgeAfterToNew = true
			case e.source == id && e.target == terminalStateID:
				edgeNewToTerminal = true
			case e.source == after && e.target == terminalStateID:
				hasTerminalEdge = true
				continue // 终态边移除，改由新节点承接
			case e.source == after:
				hasRealOutgoing = true
			}
		}
		out = append(out, l)
	}
	if !edgeAfterToNew {
		out = append(out, indent+after+" --> "+id)
	}
	// 情形 a（锚点原连终态）或情形 b（锚点是链尾且图有终态）都需要把终态挂到新节点上
	needTerminal := hasTerminalEdge || (!hasRealOutgoing && graphHasTerminal)
	if needTerminal && !edgeNewToTerminal {
		out = append(out, indent+id+" --> "+terminalStateID)
	}
	warn := !hasTerminalEdge && !hasRealOutgoing && !graphHasTerminal
	return out, warn
}

// ---------- 子命令 ----------

// newYAMLGraphCmd 仅打印 Graph 段（mermaid 接线），不输出节点定义
func newYAMLGraphCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "graph <file>",
		Short: "Print only the Graph (mermaid wiring) section of a YAML file",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			g, err := graphText(doc)
			if err != nil {
				return err
			}
			fmt.Print(strings.TrimRight(g, "\n") + "\n")
			return nil
		},
	}
}

// newYAMLNodesCmd 节点概要列表（id / 显示名 / nodeRef），不输出 steps 等大字段
func newYAMLNodesCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "nodes <file>",
		Short: "List node summary (id, display name, nodeRef) without bulky step bodies",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			nodes, err := nodesSection(doc)
			if err != nil {
				return err
			}
			ids := make([]string, 0, len(nodes))
			for id := range nodes {
				ids = append(ids, id)
			}
			sort.Strings(ids)
			for _, id := range ids {
				n, _ := nodes[id].(map[string]interface{})
				name, _ := n["name"].(string)
				ref := ""
				if cfg, ok := n["config"].(map[string]interface{}); ok {
					ref, _ = cfg["nodeRef"].(string)
				}
				fmt.Printf("%s\t%s\t%s\n", id, name, ref)
			}
			return nil
		},
	}
}

// newYAMLGetCmd 打印单个节点的完整 YAML 子树
func newYAMLGetCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "get <file> <nodeId>",
		Short: "Print one node's full YAML subtree",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			nodes, err := nodesSection(doc)
			if err != nil {
				return err
			}
			n, ok := nodes[args[1]]
			if !ok {
				return fmt.Errorf("node %q not found in Nodes", args[1])
			}
			out, err := yaml.Marshal(map[string]interface{}{args[1]: n})
			if err != nil {
				return err
			}
			fmt.Print(string(out))
			return nil
		},
	}
}

// newYAMLAddNodeCmd 追加编写态节点（config.nodeRef + params），--after 自动接线：
// 追加 after --> N；锚点原连终态 [*] 时终态边改挂到新节点（A --> [*] 变为
// A --> N、N --> [*]）；锚点无出边且图中有 [*] 时同样补 N --> [*]；
// 锚点的其他真实出边保持不动；不带 --after 时仅加节点（Graph 无边，提示用 add-edge）
func newYAMLAddNodeCmd() *cobra.Command {
	var id, ref, name, after, executor string
	var params []string
	cmd := &cobra.Command{
		Use:   "add-node <file>",
		Short: "Append a nodeRef node; --after rewires the anchor's outgoing edges through the new node",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if id == "" {
				return fmt.Errorf("--id is required")
			}
			if ref == "" {
				return fmt.Errorf("--ref is required (e.g. echo or echo@1.1.0)")
			}
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			nodes, err := nodesSection(doc)
			if err != nil {
				return err
			}
			if _, exists := nodes[id]; exists {
				return fmt.Errorf("node %q already exists in Nodes", id)
			}

			node := map[string]interface{}{}
			if name != "" {
				node["name"] = name
			}
			cfg := map[string]interface{}{"nodeRef": ref}
			if executor != "" {
				cfg["executor"] = executor
			}
			if len(params) > 0 {
				pm := map[string]interface{}{}
				for _, kv := range params {
					k, v, found := strings.Cut(kv, "=")
					if !found || k == "" {
						return fmt.Errorf("invalid --param %q, expect key=value", kv)
					}
					pm[k] = v
				}
				cfg["params"] = pm
			}
			node["config"] = cfg
			nodes[id] = node

			if after != "" {
				if _, exists := nodes[after]; !exists {
					return fmt.Errorf("--after anchor %q not found in Nodes", after)
				}
				g, err := graphText(doc)
				if err != nil {
					return err
				}
				lines := strings.Split(strings.TrimRight(g, "\n"), "\n")
				out, warnNoOutgoing := rewireAfterGraph(lines, graphIndent(lines), after, id)
				if warnNoOutgoing {
					fmt.Fprintf(os.Stderr, "warning: %s has no outgoing edge; appended %q --> %q only\n", after, after, id)
				}
				doc["Graph"] = strings.Join(out, "\n") + "\n"
			} else {
				fmt.Fprintf(os.Stderr, "note: node added without edges; wire it via `yaml add-edge` or re-run with --after\n")
			}

			if err := saveYAMLFile(args[0], doc); err != nil {
				return err
			}
			fmt.Printf("added node %s (nodeRef=%s)\n", id, ref)
			return nil
		},
	}
	cmd.Flags().StringVar(&id, "id", "", "new node ID, ASCII only (required)")
	cmd.Flags().StringVar(&ref, "ref", "", "nodeRef to reference, e.g. echo or echo@1.1.0 (required)")
	cmd.Flags().StringVar(&name, "name", "", "display name (may be non-ASCII)")
	cmd.Flags().StringVar(&executor, "executor", "", "executor selection for the new node, e.g. local / docker / <instance-ref>")
	cmd.Flags().StringArrayVar(&params, "param", nil, "node param binding, key=value, repeatable; values may be constants or {{ NodeId.field }} / {{ Param.key }} templates")
	cmd.Flags().StringVar(&after, "after", "", "anchor node ID: append the new node after it; a terminal [*] edge on the anchor is moved onto the new node")
	return cmd
}

// newYAMLAddEdgeCmd Graph 加边（幂等：同对的边含带 label 的已存在则跳过）
func newYAMLAddEdgeCmd() *cobra.Command {
	var from, to string
	cmd := &cobra.Command{
		Use:   "add-edge <file>",
		Short: "Add an edge to Graph (idempotent)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if from == "" || to == "" {
				return fmt.Errorf("--from and --to are required")
			}
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			g, err := graphText(doc)
			if err != nil {
				return err
			}
			lines := strings.Split(strings.TrimRight(g, "\n"), "\n")
			for _, l := range lines {
				if e, ok := parseEdgeLine(l); ok && e.source == from && e.target == to {
					fmt.Printf("edge %s --> %s already exists\n", from, to)
					return nil
				}
			}
			lines = append(lines, graphIndent(lines)+from+" --> "+to)
			doc["Graph"] = strings.Join(lines, "\n") + "\n"
			if err := saveYAMLFile(args[0], doc); err != nil {
				return err
			}
			fmt.Printf("added edge %s --> %s\n", from, to)
			return nil
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "source node ID ([*] allowed)")
	cmd.Flags().StringVar(&to, "to", "", "target node ID ([*] allowed)")
	return cmd
}

// newYAMLRemoveEdgeCmd Graph 删边（按 source/target 对匹配，label 不影响匹配）
func newYAMLRemoveEdgeCmd() *cobra.Command {
	var from, to string
	cmd := &cobra.Command{
		Use:   "remove-edge <file>",
		Short: "Remove edges from Graph by source/target pair",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if from == "" || to == "" {
				return fmt.Errorf("--from and --to are required")
			}
			doc, err := loadYAMLFile(args[0])
			if err != nil {
				return err
			}
			g, err := graphText(doc)
			if err != nil {
				return err
			}
			var out []string
			removed := 0
			for _, l := range strings.Split(strings.TrimRight(g, "\n"), "\n") {
				if e, ok := parseEdgeLine(l); ok && e.source == from && e.target == to {
					removed++
					continue
				}
				out = append(out, l)
			}
			if removed == 0 {
				return fmt.Errorf("edge %s --> %s not found in Graph", from, to)
			}
			doc["Graph"] = strings.Join(out, "\n") + "\n"
			if err := saveYAMLFile(args[0], doc); err != nil {
				return err
			}
			fmt.Printf("removed %d edge(s) %s --> %s\n", removed, from, to)
			return nil
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "source node ID ([*] allowed)")
	cmd.Flags().StringVar(&to, "to", "", "target node ID ([*] allowed)")
	return cmd
}
