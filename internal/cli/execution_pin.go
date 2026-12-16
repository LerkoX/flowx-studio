package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// ---------------------------------------------------------------------------
// 执行画布钉住（execution-pinned replay-edit）
//
// 用户说「钉住 <E> / 钉住画布」后，该执行实例的快照就是画布的唯一事实来源：
//   - 禁止 workflow create/update/run，不改流水线定义；
//   - 后续 add-node/set-param/connect/continue 默认作用于 pinned execution；
//   - 所有修改经 POST /executions/:id/continue {"yaml":..., "run":false} 写回
//     执行快照，再由 execution continue 执行新增/未完成节点。
//
// 状态文件与 auth.token 同目录：<data-dir>/pinned_execution.json。
// ---------------------------------------------------------------------------

type pinnedExecutionState struct {
	ExecutionID int64  `json:"executionId"`
	WorkflowID  int64  `json:"workflowId,omitempty"`
	Status      string `json:"status,omitempty"`
	PinnedAt    string `json:"pinnedAt"`
}

func pinnedExecutionPath() string {
	return filepath.Join(studioDataDir(), "pinned_execution.json")
}

func readPinnedExecution() (*pinnedExecutionState, error) {
	raw, err := os.ReadFile(pinnedExecutionPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read pinned execution: %w", err)
	}
	var st pinnedExecutionState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("parse %s: %w", pinnedExecutionPath(), err)
	}
	if st.ExecutionID <= 0 {
		return nil, nil
	}
	return &st, nil
}

func writePinnedExecution(st *pinnedExecutionState) error {
	dir := studioDataDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create data dir: %w", err)
	}
	buf, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	buf = append(buf, '\n')
	tmp := pinnedExecutionPath() + ".tmp"
	if err := os.WriteFile(tmp, buf, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, pinnedExecutionPath())
}

func clearPinnedExecution() error {
	err := os.Remove(pinnedExecutionPath())
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// resolveExecutionID：--id 优先；未提供则回退到当前钉住的执行。
func resolveExecutionID(ctx context.Context, id int64) (int64, error) {
	if id > 0 {
		return id, nil
	}
	st, err := readPinnedExecution()
	if err != nil {
		return 0, err
	}
	if st != nil && st.ExecutionID > 0 {
		return st.ExecutionID, nil
	}
	return 0, fmt.Errorf("--id is required (or pin an execution first: flowx-studio execution pin --id <E>)")
}

func printJSONValue(v interface{}) {
	buf, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(buf))
}

// executionDetail 执行详情（metadata 在 API 里可能是 JSON 字符串或对象）。
type executionDetail struct {
	ID           int64           `json:"id"`
	WorkflowID   int64           `json:"workflowId"`
	Status       string          `json:"status"`
	ErrorMessage string          `json:"errorMessage,omitempty"`
	ErrorNodeID  string          `json:"errorNodeId,omitempty"`
	Metadata     json.RawMessage `json:"metadata,omitempty"`
}

func fetchExecutionDetail(ctx context.Context, id int64) (*executionDetail, error) {
	data, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(id, 10), nil, nil)
	if err != nil {
		return nil, fail("get execution", err, false)
	}
	var d executionDetail
	if err := json.Unmarshal(data, &d); err != nil {
		return nil, fmt.Errorf("parse execution detail: %w", err)
	}
	return &d, nil
}

func fetchExecutionNodeStatuses(ctx context.Context, id int64) (map[string]string, error) {
	data, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(id, 10)+"/nodes", nil, nil)
	if err != nil {
		return nil, err
	}
	var nodes []executionNodeJSON
	if err := json.Unmarshal(data, &nodes); err != nil {
		return nil, err
	}
	out := make(map[string]string, len(nodes))
	for _, n := range nodes {
		out[n.NodeID] = n.Status
	}
	return out, nil
}

func fetchExecutionSnapshotYAML(ctx context.Context, id int64) (string, error) {
	data, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(id, 10)+"/yaml", nil, nil)
	if err != nil {
		return "", fail("get execution yaml", err, false)
	}
	var resp struct {
		YAML        string `json:"yaml"`
		HasSnapshot bool   `json:"hasSnapshot"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		return "", fmt.Errorf("parse execution yaml response: %w", err)
	}
	if !resp.HasSnapshot || strings.TrimSpace(resp.YAML) == "" {
		return "", fmt.Errorf("execution %d has no runtime snapshot", id)
	}
	return resp.YAML, nil
}

func parseSnapshotDoc(raw string) (map[string]interface{}, error) {
	doc := map[string]interface{}{}
	if err := yaml.Unmarshal([]byte(raw), &doc); err != nil {
		return nil, fmt.Errorf("parse snapshot yaml: %w", err)
	}
	if len(doc) == 0 {
		return nil, fmt.Errorf("snapshot yaml is empty")
	}
	return doc, nil
}

func submitSnapshotUpdate(ctx context.Context, id int64, doc map[string]interface{}, run bool) error {
	out, err := yaml.Marshal(doc)
	if err != nil {
		return fmt.Errorf("encode snapshot yaml: %w", err)
	}
	body := map[string]interface{}{"yaml": string(out)}
	if !run {
		body["run"] = false
	}
	if _, err := do(ctx, http.MethodPost,
		"/executions/"+strconv.FormatInt(id, 10)+"/continue", nil, body); err != nil {
		return fail("update execution snapshot", err, false)
	}
	return nil
}

func ensureExecutionEditable(ctx context.Context, id int64) error {
	detail, err := fetchExecutionDetail(ctx, id)
	if err != nil {
		return err
	}
	switch detail.Status {
	case "running", "paused":
		return fmt.Errorf("execution %d is %s; snapshot editing requires a finished execution (success/failed/cancelled)", id, detail.Status)
	}
	return nil
}

func parseKeyValueParams(items []string) (map[string]string, error) {
	out := map[string]string{}
	for _, kv := range items {
		k, v, ok := strings.Cut(kv, "=")
		k = strings.TrimSpace(k)
		if !ok || k == "" {
			return nil, fmt.Errorf("invalid --param %q, expect key=value", kv)
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("at least one --param key=value is required")
	}
	return out, nil
}

func snapshotNodesMap(doc map[string]interface{}) (map[string]interface{}, error) {
	nodes, _ := doc["Nodes"].(map[string]interface{})
	if len(nodes) == 0 {
		return nil, fmt.Errorf("snapshot has no Nodes")
	}
	return nodes, nil
}

func addGraphEdgeToDoc(doc map[string]interface{}, from, to string) (bool, error) {
	g, err := graphText(doc)
	if err != nil {
		return false, err
	}
	lines := strings.Split(strings.TrimRight(g, "\n"), "\n")
	for _, l := range lines {
		if e, ok := parseEdgeLine(l); ok && e.source == from && e.target == to {
			return false, nil
		}
	}
	lines = append(lines, graphIndent(lines)+from+" --> "+to)
	doc["Graph"] = strings.Join(lines, "\n") + "\n"
	return true, nil
}

// applyAddNodeToDoc 向快照 doc 追加编写态节点（nodeRef + executor + params）。
// 返回新增边列表，便于输出摘要。
func applyAddNodeToDoc(doc map[string]interface{}, spec struct {
	ID, Ref, Name, Executor string
	Params                  map[string]string
	After                   string
	EdgeFrom, EdgeTo        []string
}) ([]string, error) {
	if spec.ID == "" {
		return nil, fmt.Errorf("--node is required (new node ID, ASCII only)")
	}
	if spec.Ref == "" {
		return nil, fmt.Errorf("--ref is required (e.g. tela-gen@1.0.0)")
	}
	nodes, err := snapshotNodesMap(doc)
	if err != nil {
		return nil, err
	}
	if _, exists := nodes[spec.ID]; exists {
		return nil, fmt.Errorf("node %q already exists in execution snapshot", spec.ID)
	}
	executor := strings.TrimSpace(spec.Executor)
	if executor == "" {
		executor = "local"
	}
	node := map[string]interface{}{}
	if spec.Name != "" {
		node["name"] = spec.Name
	}
	cfg := map[string]interface{}{"nodeRef": spec.Ref, "executor": executor}
	if len(spec.Params) > 0 {
		pm := map[string]interface{}{}
		for k, v := range spec.Params {
			pm[k] = v
		}
		cfg["params"] = pm
	}
	node["config"] = cfg
	nodes[spec.ID] = node

	var added []string
	if strings.TrimSpace(spec.After) != "" {
		if _, ok := nodes[spec.After]; !ok {
			return nil, fmt.Errorf("--after anchor %q not found in snapshot Nodes", spec.After)
		}
		g, err := graphText(doc)
		if err != nil {
			return nil, err
		}
		lines := strings.Split(strings.TrimRight(g, "\n"), "\n")
		out, _ := rewireAfterGraph(lines, graphIndent(lines), spec.After, spec.ID)
		doc["Graph"] = strings.Join(out, "\n") + "\n"
		added = append(added, spec.After+" --> "+spec.ID)
	}
	for _, from := range spec.EdgeFrom {
		from = strings.TrimSpace(from)
		if from == "" {
			continue
		}
		if from != terminalStateID {
			if _, ok := nodes[from]; !ok {
				return nil, fmt.Errorf("--edge-from node %q not found in snapshot Nodes", from)
			}
		}
		ok, err := addGraphEdgeToDoc(doc, from, spec.ID)
		if err != nil {
			return nil, err
		}
		if ok {
			added = append(added, from+" --> "+spec.ID)
		}
	}
	for _, to := range spec.EdgeTo {
		to = strings.TrimSpace(to)
		if to == "" {
			continue
		}
		if to != terminalStateID {
			if _, ok := nodes[to]; !ok {
				return nil, fmt.Errorf("--edge-to node %q not found in snapshot Nodes", to)
			}
		}
		ok, err := addGraphEdgeToDoc(doc, spec.ID, to)
		if err != nil {
			return nil, err
		}
		if ok {
			added = append(added, spec.ID+" --> "+to)
		}
	}
	return added, nil
}

func applySetParamsToDoc(doc map[string]interface{}, nodeID string, params map[string]string) error {
	if nodeID == "" {
		return fmt.Errorf("--node is required")
	}
	nodes, err := snapshotNodesMap(doc)
	if err != nil {
		return err
	}
	raw, ok := nodes[nodeID]
	if !ok {
		return fmt.Errorf("node %q not found in snapshot Nodes", nodeID)
	}
	node, ok := raw.(map[string]interface{})
	if !ok {
		return fmt.Errorf("node %q has invalid structure", nodeID)
	}
	cfg, ok := node["config"].(map[string]interface{})
	if !ok {
		cfg = map[string]interface{}{}
		node["config"] = cfg
	}
	pm, ok := cfg["params"].(map[string]interface{})
	if !ok {
		pm = map[string]interface{}{}
		cfg["params"] = pm
	}
	for k, v := range params {
		pm[k] = v
	}
	return nil
}

// parseNodeField 解析 "Node.field" 形式（节点 ID/参数名不允许含点）。
func parseNodeField(s string) (string, string, error) {
	node, field, ok := strings.Cut(strings.TrimSpace(s), ".")
	if !ok || node == "" || field == "" {
		return "", "", fmt.Errorf("invalid reference %q, expect Node.field", s)
	}
	return node, field, nil
}

func applyConnectToDoc(doc map[string]interface{}, fromRef, toRef string) (string, error) {
	fromNode, fromField, err := parseNodeField(fromRef)
	if err != nil {
		return "", fmt.Errorf("--from: %w", err)
	}
	toNode, toParam, err := parseNodeField(toRef)
	if err != nil {
		return "", fmt.Errorf("--to: %w", err)
	}
	nodes, err := snapshotNodesMap(doc)
	if err != nil {
		return "", err
	}
	if _, ok := nodes[fromNode]; !ok {
		return "", fmt.Errorf("source node %q not found in snapshot Nodes", fromNode)
	}
	if _, ok := nodes[toNode]; !ok {
		return "", fmt.Errorf("target node %q not found in snapshot Nodes", toNode)
	}
	binding := fmt.Sprintf("{{ %s.%s }}", fromNode, fromField)
	if err := applySetParamsToDoc(doc, toNode, map[string]string{toParam: binding}); err != nil {
		return "", err
	}
	if _, err := addGraphEdgeToDoc(doc, fromNode, toNode); err != nil {
		return "", err
	}
	return binding, nil
}

// ---------------------------------------------------------------------------
// 子命令
// ---------------------------------------------------------------------------

func newExecutionPinCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "pin",
		Short: "Pin an execution snapshot as the active canvas target (no workflow changes)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if id <= 0 {
				return fmt.Errorf("--id is required")
			}
			detail, err := fetchExecutionDetail(cmd.Context(), id)
			if err != nil {
				return err
			}
			st := &pinnedExecutionState{
				ExecutionID: id,
				WorkflowID:  detail.WorkflowID,
				Status:      detail.Status,
				PinnedAt:    time.Now().UTC().Format(time.RFC3339),
			}
			if err := writePinnedExecution(st); err != nil {
				return err
			}
			if JSONOutput {
				printJSONValue(st)
				return nil
			}
			fmt.Printf("pinned execution %d (workflow=%d status=%s). 后续 execution 命令省略 --id 即作用于该执行快照；不要修改 workflow 定义。\n",
				st.ExecutionID, st.WorkflowID, st.Status)
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID to pin (required)")
	return cmd
}

func newExecutionUnpinCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "unpin",
		Short: "Remove the pinned execution target",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := readPinnedExecution()
			if err != nil {
				return err
			}
			if err := clearPinnedExecution(); err != nil {
				return err
			}
			if JSONOutput {
				printJSONValue(map[string]interface{}{"pinned": false, "executionId": func() int64 {
					if st != nil {
						return st.ExecutionID
					}
					return 0
				}()})
				return nil
			}
			if st == nil {
				fmt.Println("no pinned execution")
			} else {
				fmt.Printf("unpinned execution %d\n", st.ExecutionID)
			}
			return nil
		},
	}
	return cmd
}

func newExecutionCurrentCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "current",
		Short: "Show the currently pinned execution (refreshes status from server when available)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := readPinnedExecution()
			if err != nil {
				return err
			}
			if st == nil {
				if JSONOutput {
					printJSONValue(map[string]interface{}{"pinned": false})
				} else {
					fmt.Println("no pinned execution")
				}
				return nil
			}
			refreshed := *st
			if detail, derr := fetchExecutionDetail(cmd.Context(), st.ExecutionID); derr == nil {
				refreshed.Status = detail.Status
				refreshed.WorkflowID = detail.WorkflowID
			}
			out := map[string]interface{}{
				"pinned":      true,
				"executionId": refreshed.ExecutionID,
				"workflowId":  refreshed.WorkflowID,
				"status":      refreshed.Status,
				"pinnedAt":    refreshed.PinnedAt,
			}
			if JSONOutput {
				printJSONValue(out)
				return nil
			}
			fmt.Printf("pinned execution %d workflow=%d status=%s pinnedAt=%s\n",
				refreshed.ExecutionID, refreshed.WorkflowID, refreshed.Status, refreshed.PinnedAt)
			return nil
		},
	}
	return cmd
}

func newExecutionAddNodeCmd() *cobra.Command {
	var id int64
	var nodeID, ref, name, executor, after string
	var params, edgeFrom, edgeTo []string
	var run bool
	cmd := &cobra.Command{
		Use:   "add-node",
		Short: "Append a node to the pinned execution snapshot (writes snapshot via continue --no-run)",
		Long: `Append a writable node to the pinned execution's runtime snapshot.
Never touches the workflow definition.

Examples:
  flowx-studio execution add-node --node TelaLora --ref tela-lora@1.0.0 \
      --param lora_1=foo.safetensors:1.0:fold
  flowx-studio execution add-node --node TelaLoad --ref tela-load@1.0.0 \
      --edge-from TelaLora --param checkpoint=minimax_h3_ref2va_pruned_int8_convrot.safetensors`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolved, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolved
			if err := ensureExecutionEditable(cmd.Context(), id); err != nil {
				return err
			}
			var pm map[string]string
			if len(params) > 0 {
				pm, err = parseKeyValueParams(params)
				if err != nil {
					return err
				}
			}
			snap, err := fetchExecutionSnapshotYAML(cmd.Context(), id)
			if err != nil {
				return err
			}
			doc, err := parseSnapshotDoc(snap)
			if err != nil {
				return err
			}
			added, err := applyAddNodeToDoc(doc, struct {
				ID, Ref, Name, Executor string
				Params                  map[string]string
				After                   string
				EdgeFrom, EdgeTo        []string
			}{ID: nodeID, Ref: ref, Name: name, Executor: executor, Params: pm,
				After: after, EdgeFrom: splitCSV(edgeFrom), EdgeTo: splitCSV(edgeTo)})
			if err != nil {
				return err
			}
			if err := submitSnapshotUpdate(cmd.Context(), id, doc, run); err != nil {
				return err
			}
			result := map[string]interface{}{
				"executionId": id, "node": nodeID, "nodeRef": ref,
				"executor": defaultExecutor(executor), "edgesAdded": added,
				"updated": true, "run": run,
			}
			if JSONOutput {
				printJSONValue(result)
				return nil
			}
			fmt.Printf("execution %d snapshot updated: added node %s (ref=%s executor=%s)",
				id, nodeID, ref, defaultExecutor(executor))
			if len(added) > 0 {
				fmt.Printf(" edges=%v", added)
			}
			if run {
				fmt.Println(" — continued running")
			} else {
				fmt.Println(" — not running (use `flowx-studio execution continue` to execute new nodes)")
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&nodeID, "node", "", "new node ID, ASCII only (required)")
	cmd.Flags().StringVar(&ref, "ref", "", "nodeRef to reference, e.g. tela-gen@1.0.0 (required)")
	cmd.Flags().StringVar(&name, "name", "", "display name (may be non-ASCII)")
	cmd.Flags().StringVar(&executor, "executor", "local", "executor selection for the new node (default local)")
	cmd.Flags().StringArrayVar(&params, "param", nil, "node param binding, key=value, repeatable")
	cmd.Flags().StringVar(&after, "after", "", "anchor node ID: rewire anchor's terminal edge through the new node")
	cmd.Flags().StringArrayVar(&edgeFrom, "edge-from", nil, "add edge from existing node(s) to the new node (repeatable/comma-separated)")
	cmd.Flags().StringArrayVar(&edgeTo, "edge-to", nil, "add edge from the new node to existing node(s) (repeatable/comma-separated)")
	cmd.Flags().BoolVar(&run, "run", false, "also continue the execution after updating the snapshot")
	return cmd
}

func defaultExecutor(e string) string {
	if strings.TrimSpace(e) == "" {
		return "local"
	}
	return strings.TrimSpace(e)
}

func splitCSV(items []string) []string {
	var out []string
	for _, item := range items {
		for _, p := range strings.Split(item, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				out = append(out, p)
			}
		}
	}
	return out
}

func newExecutionSetParamCmd() *cobra.Command {
	var id int64
	var nodeID string
	var params []string
	var run bool
	cmd := &cobra.Command{
		Use:   "set-param",
		Short: "Set params on a non-SUCCESS node in the pinned execution snapshot",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolved, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolved
			if err := ensureExecutionEditable(cmd.Context(), id); err != nil {
				return err
			}
			if nodeID == "" {
				return fmt.Errorf("--node is required")
			}
			pm, err := parseKeyValueParams(params)
			if err != nil {
				return err
			}
			if statuses, serr := fetchExecutionNodeStatuses(cmd.Context(), id); serr == nil {
				if st := statuses[nodeID]; st == "success" || st == "running" {
					return fmt.Errorf("node %q is %s and cannot be modified in the snapshot; reset it first: flowx-studio execution continue --id %d --from %s --no-run", nodeID, strings.ToUpper(st), id, nodeID)
				}
			}
			snap, err := fetchExecutionSnapshotYAML(cmd.Context(), id)
			if err != nil {
				return err
			}
			doc, err := parseSnapshotDoc(snap)
			if err != nil {
				return err
			}
			if err := applySetParamsToDoc(doc, nodeID, pm); err != nil {
				return err
			}
			if err := submitSnapshotUpdate(cmd.Context(), id, doc, run); err != nil {
				return err
			}
			result := map[string]interface{}{
				"executionId": id, "node": nodeID, "params": pm,
				"updated": true, "run": run,
			}
			if JSONOutput {
				printJSONValue(result)
				return nil
			}
			keys := make([]string, 0, len(pm))
			for k := range pm {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			fmt.Printf("execution %d snapshot updated: %s params=%v", id, nodeID, keys)
			if run {
				fmt.Println(" — continued running")
			} else {
				fmt.Println(" — not running (use `flowx-studio execution continue` to execute)")
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&nodeID, "node", "", "target node ID (required)")
	cmd.Flags().StringArrayVar(&params, "param", nil, "param key=value, repeatable (required)")
	cmd.Flags().BoolVar(&run, "run", false, "also continue the execution after updating the snapshot")
	return cmd
}

func newExecutionConnectCmd() *cobra.Command {
	var id int64
	var fromRef, toRef string
	var run bool
	cmd := &cobra.Command{
		Use:   "connect",
		Short: "Bind a target node param to an upstream output and add the graph edge in the pinned snapshot",
		Long: `Connect an upstream output to a downstream param in the pinned execution snapshot:
  sets Nodes.<to-node>.config.params.<param> = "{{ <from-node>.<field> }}"
  and adds edge <from-node> --> <to-node> to Graph (idempotent).`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolved, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolved
			if err := ensureExecutionEditable(cmd.Context(), id); err != nil {
				return err
			}
			snap, err := fetchExecutionSnapshotYAML(cmd.Context(), id)
			if err != nil {
				return err
			}
			doc, err := parseSnapshotDoc(snap)
			if err != nil {
				return err
			}
			binding, err := applyConnectToDoc(doc, fromRef, toRef)
			if err != nil {
				return err
			}
			if err := submitSnapshotUpdate(cmd.Context(), id, doc, run); err != nil {
				return err
			}
			result := map[string]interface{}{
				"executionId": id, "from": fromRef, "to": toRef,
				"binding": binding, "updated": true, "run": run,
			}
			if JSONOutput {
				printJSONValue(result)
				return nil
			}
			fmt.Printf("execution %d snapshot updated: connected %s -> %s (%s)", id, fromRef, toRef, binding)
			if run {
				fmt.Println(" — continued running")
			} else {
				fmt.Println(" — not running")
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&fromRef, "from", "", "upstream Node.field, e.g. LoadChar.image (required)")
	cmd.Flags().StringVar(&toRef, "to", "", "downstream Node.param, e.g. TelaGen.image (required)")
	cmd.Flags().BoolVar(&run, "run", false, "also continue the execution after updating the snapshot")
	return cmd
}

// ---------------------------------------------------------------------------
// execution doctor：对象存活检查
// ---------------------------------------------------------------------------

var objectIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{16,64}$`)

type doctorObjectCheck struct {
	Key    string `json:"key"`
	Kind   string `json:"kind"`
	ID     string `json:"id"`
	Status string `json:"status"` // ok | expired | error | skipped
	Detail string `json:"detail,omitempty"`
}

type doctorReport struct {
	ExecutionID    int64               `json:"executionId"`
	Pinned         bool                `json:"pinned"`
	WorkflowID     int64               `json:"workflowId"`
	Status         string              `json:"status"`
	SnapshotExists bool                `json:"snapshotExists"`
	NodeCount      int                 `json:"nodeCount"`
	ObjectChecks   []doctorObjectCheck `json:"objectChecks"`
	Expired        []string            `json:"expired"`
	ServiceURL     string              `json:"serviceUrl,omitempty"`
	Notes          []string            `json:"notes,omitempty"`
}

// parseMetadataOutputs 解析 API metadata（可能是 {"error":...,"metadata":{...}}
// 的 JSON 字符串，或直接对象），返回扁平输出键值（值字符串化）。
func parseMetadataOutputs(raw json.RawMessage) map[string]string {
	out := map[string]string{}
	if len(raw) == 0 || string(raw) == "null" {
		return out
	}
	var v interface{}
	if err := json.Unmarshal(raw, &v); err != nil {
		return out
	}
	for depth := 0; depth < 3; depth++ {
		if s, ok := v.(string); ok {
			var inner interface{}
			if err := json.Unmarshal([]byte(s), &inner); err != nil {
				return out
			}
			v = inner
			continue
		}
		break
	}
	obj, ok := v.(map[string]interface{})
	if !ok {
		return out
	}
	if nested, ok := obj["metadata"].(map[string]interface{}); ok {
		obj = nested
	}
	for k, val := range obj {
		switch tv := val.(type) {
		case string:
			out[k] = tv
		case float64:
			out[k] = strconv.FormatFloat(tv, 'f', -1, 64)
		case bool:
			out[k] = strconv.FormatBool(tv)
		}
	}
	return out
}

// probeInferenceObject 检查推理服务对象是否存在。
func probeInferenceObject(ctx context.Context, baseURL, token, kind, id string) doctorObjectCheck {
	client := &http.Client{Timeout: 15 * time.Second}
	path := ""
	switch kind {
	case "image":
		path = "/images/" + id + "?thumb=1"
	case "video":
		path = "/videos/" + id
	case "audio":
		path = "/audios/" + id
	default:
		return doctorObjectCheck{ID: id, Kind: kind, Status: "skipped", Detail: "no probe endpoint for this kind"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+path, nil)
	if err != nil {
		return doctorObjectCheck{ID: id, Kind: kind, Status: "error", Detail: err.Error()}
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	// 只需探活：Range 减少传输；服务端不支持 Range 时立即关闭 body。
	req.Header.Set("Range", "bytes=0-0")
	resp, err := client.Do(req)
	if err != nil {
		return doctorObjectCheck{ID: id, Kind: kind, Status: "error", Detail: err.Error()}
	}
	defer resp.Body.Close()
	_, _ = io.CopyN(io.Discard, resp.Body, 64)
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent:
		return doctorObjectCheck{ID: id, Kind: kind, Status: "ok"}
	case http.StatusNotFound:
		return doctorObjectCheck{ID: id, Kind: kind, Status: "expired", Detail: "HTTP 404"}
	case http.StatusUnauthorized, http.StatusForbidden:
		return doctorObjectCheck{ID: id, Kind: kind, Status: "error", Detail: fmt.Sprintf("HTTP %d (auth)", resp.StatusCode)}
	default:
		return doctorObjectCheck{ID: id, Kind: kind, Status: "error", Detail: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
}

func objectKindFromMetadataKey(key string) (kind string, ok bool) {
	k := strings.ToLower(key)
	// 键形如 Gen.image / LoadBg.image / Gen.video / Gen.audio
	switch {
	case strings.HasSuffix(k, ".image") || strings.HasSuffix(k, ".images"):
		return "image", true
	case strings.HasSuffix(k, ".video") || strings.HasSuffix(k, ".videos"):
		return "video", true
	case strings.HasSuffix(k, ".audio") || strings.HasSuffix(k, ".audios"):
		return "audio", true
	}
	return "", false
}

func snapshotParamString(doc map[string]interface{}, key string) string {
	p, _ := doc["Param"].(map[string]interface{})
	if p == nil {
		return ""
	}
	v, _ := p[key].(string)
	v = strings.TrimSpace(v)
	if strings.Contains(v, "{{") {
		return ""
	}
	return v
}

func newExecutionDoctorCmd() *cobra.Command {
	var id int64
	var serviceURL, serviceToken string
	cmd := &cobra.Command{
		Use:   "doctor",
		Short: "Check a pinned execution snapshot: status, nodes, and referenced object liveness",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolved, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolved
			detail, err := fetchExecutionDetail(cmd.Context(), id)
			if err != nil {
				return err
			}
			st, _ := readPinnedExecution()
			report := doctorReport{
				ExecutionID: id,
				Pinned:      st != nil && st.ExecutionID == id,
				WorkflowID:  detail.WorkflowID,
				Status:      detail.Status,
			}

			snap, snapErr := fetchExecutionSnapshotYAML(cmd.Context(), id)
			var doc map[string]interface{}
			if snapErr == nil {
				doc, err = parseSnapshotDoc(snap)
				if err != nil {
					report.Notes = append(report.Notes, "snapshot parse: "+err.Error())
				} else {
					report.SnapshotExists = true
					if nodes, _ := doc["Nodes"].(map[string]interface{}); nodes != nil {
						report.NodeCount = len(nodes)
					}
				}
			} else {
				report.Notes = append(report.Notes, snapErr.Error())
			}

			baseURL := strings.TrimSpace(serviceURL)
			token := strings.TrimSpace(serviceToken)
			if baseURL == "" {
				if ex := strings.TrimSpace(os.Getenv("FLOWX_INFER_URL")); ex != "" {
					baseURL = ex
				}
			}
			if token == "" {
				if tk := strings.TrimSpace(os.Getenv("FLOWX_INFER_TOKEN")); tk != "" {
					token = tk
				}
			}
			if baseURL == "" && doc != nil {
				baseURL = snapshotParamString(doc, "service_url")
				if baseURL == "" {
					baseURL = snapshotParamString(doc, "service_url_host")
				}
			}
			if token == "" && doc != nil {
				token = snapshotParamString(doc, "service_token")
			}
			report.ServiceURL = baseURL

			meta := parseMetadataOutputs(detail.Metadata)
			type candidate struct {
				key  string
				kind string
				id   string
			}
			var cands []candidate
			keys := make([]string, 0, len(meta))
			for k := range meta {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				kind, ok := objectKindFromMetadataKey(k)
				if !ok {
					continue
				}
				val := strings.TrimSpace(meta[k])
				if !objectIDPattern.MatchString(val) {
					continue
				}
				cands = append(cands, candidate{key: k, kind: kind, id: val})
			}
			// 同一对象 id 只探一次（可能被多个输出键共享）
			probeCache := map[string]doctorObjectCheck{}
			for _, c := range cands {
				if baseURL == "" {
					report.ObjectChecks = append(report.ObjectChecks, doctorObjectCheck{
						Key: c.key, Kind: c.kind, ID: c.id, Status: "skipped", Detail: "no service_url (set --service-url/-token or env FLOWX_INFER_URL/TOKEN)",
					})
					continue
				}
				pc, ok := probeCache[c.id+"|"+c.kind]
				if !ok {
					pc = probeInferenceObject(cmd.Context(), baseURL, token, c.kind, c.id)
					probeCache[c.id+"|"+c.kind] = pc
				}
				pc.Key = c.key
				report.ObjectChecks = append(report.ObjectChecks, pc)
				if pc.Status == "expired" {
					report.Expired = append(report.Expired, c.key+"="+c.id)
				}
			}
			report.Expired = dedupeStrings(report.Expired)

			if JSONOutput {
				printJSONValue(report)
			} else {
				fmt.Printf("execution %d workflow=%d status=%s pinned=%v snapshot=%v nodes=%d\n",
					report.ExecutionID, report.WorkflowID, report.Status, report.Pinned,
					report.SnapshotExists, report.NodeCount)
				if len(report.ObjectChecks) == 0 {
					fmt.Println("object checks: none (no media object ids found in execution metadata)")
				}
				for _, oc := range report.ObjectChecks {
					extra := ""
					if oc.Detail != "" {
						extra = " (" + oc.Detail + ")"
					}
					fmt.Printf("  [%s] %-18s %s %s%s\n", oc.Status, oc.Key, oc.Kind, oc.ID, extra)
				}
				for _, n := range report.Notes {
					fmt.Printf("note: %s\n", n)
				}
				if len(report.Expired) > 0 {
					fmt.Println("hint: expired upstream object(s) — add/replace with a load-image/load-video node via `execution add-node` + `execution connect`, or reset obj-producing node with `execution continue --from <node>`")
				}
			}
			if len(report.Expired) > 0 {
				return fmt.Errorf("doctor found %d expired object(s): %s", len(report.Expired), strings.Join(report.Expired, ", "))
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&serviceURL, "service-url", "", "inference service URL (default: snapshot Param.service_url or FLOWX_INFER_URL)")
	cmd.Flags().StringVar(&serviceToken, "service-token", "", "inference service token (default: snapshot Param.service_token or FLOWX_INFER_TOKEN)")
	return cmd
}

func dedupeStrings(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
