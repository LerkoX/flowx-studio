package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// executionJSON 执行记录（对应 model.Execution）
type executionJSON struct {
	ID           int64                  `json:"id"`
	WorkflowID   int64                  `json:"workflowId"`
	Status       string                 `json:"status"`
	Trigger      string                 `json:"trigger"`
	StartedAt    string                 `json:"startedAt,omitempty"`
	CompletedAt  string                 `json:"completedAt,omitempty"`
	DurationMs   int                    `json:"durationMs,omitempty"`
	ErrorMessage string                 `json:"errorMessage,omitempty"`
	ErrorNodeID  string                 `json:"errorNodeId,omitempty"`
	Metadata     map[string]interface{} `json:"metadata,omitempty"`
}

// executionNodeJSON 执行节点（对应 model.ExecutionNode）
type executionNodeJSON struct {
	NodeID     string `json:"nodeId"`
	NodeName   string `json:"nodeName,omitempty"`
	Status     string `json:"status"`
	DurationMs *int   `json:"durationMs,omitempty"`
	Output     string `json:"output,omitempty"`
	Error      string `json:"error,omitempty"`
}

// executionLogJSON 执行日志（对应 model.ExecutionLog）
type executionLogJSON struct {
	NodeID   string `json:"nodeId,omitempty"`
	NodeName string `json:"nodeName,omitempty"`
	StepName string `json:"stepName,omitempty"`
	Level    string `json:"level"`
	Message  string `json:"message"`
	Output   string `json:"output,omitempty"`
	Time     string `json:"timestamp"`
}

// NewExecutionCmd 执行实例查询与续跑命令组
func NewExecutionCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "execution",
		Short: "Query workflow executions (logs, node outputs, metadata) and continue finished executions",
	}
	cmd.AddCommand(
		newExecutionListCmd(),
		newExecutionGetCmd(),
		newExecutionYAMLCmd(),
		newExecutionNodesCmd(),
		newExecutionLogsCmd(),
		newExecutionWatchCmd(),
		newExecutionContinueCmd(),
		newExecutionPauseCmd(),
		newExecutionResumeCmd(),
		newExecutionCancelCmd(),
		newExecutionPinCmd(),
		newExecutionUnpinCmd(),
		newExecutionCurrentCmd(),
		newExecutionAddNodeCmd(),
		newExecutionSetParamCmd(),
		newExecutionConnectCmd(),
		newExecutionDoctorCmd(),
	)
	// YAML 快照历史：history / show-snap / diff / restore / undo（见 snapshot.go）
	addSnapshotCommands(cmd, snapKindExecution)
	return cmd
}

// newExecutionYAMLCmd 输出执行实例的运行时快照 YAML（剥离 runtime 状态段）。
// 快照是该执行的独立图定义（与流水线模板解耦），可导出后修改、
// 再通过 execution continue --file 提交以追加/修改未运行节点
func newExecutionYAMLCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "yaml",
		Short: "Print the execution's runtime snapshot YAML (edit it and pass to execution continue --file)",
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			data, err := do(cmd.Context(), http.MethodGet,
				"/executions/"+strconv.FormatInt(id, 10)+"/yaml", nil, nil)
			if err != nil {
				return fail("get execution yaml", err, false)
			}
			var resp struct {
				YAML        string `json:"yaml"`
				HasSnapshot bool   `json:"hasSnapshot"`
			}
			if err := json.Unmarshal(data, &resp); err != nil {
				return fail("parse response", err, false)
			}
			if !resp.HasSnapshot {
				return fail("get execution yaml", fmt.Errorf("execution %d has no runtime snapshot (创建于快照功能上线前)", id), false)
			}
			// 原样输出到 stdout，便于重定向：execution yaml --id 97 > snap.yaml
			fmt.Print(resp.YAML)
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	return cmd
}

func newExecutionListCmd() *cobra.Command {
	var workflowID int64
	var status string
	var page, pageSize int
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List executions, optionally filtered by workflow ID",
		RunE: func(cmd *cobra.Command, args []string) error {
			q := url.Values{}
			if workflowID > 0 {
				q.Set("workflow_id", strconv.FormatInt(workflowID, 10))
			}
			if status != "" {
				q.Set("status", status)
			}
			q.Set("page", strconv.Itoa(page))
			q.Set("page_size", strconv.Itoa(pageSize))

			data, err := do(cmd.Context(), http.MethodGet, "/executions", q, nil)
			if err != nil {
				return fail("list executions", err, false)
			}
			printData(data, func() {
				var resp struct {
					Items []executionJSON `json:"items"`
					Total int             `json:"total"`
				}
				_ = json.Unmarshal(data, &resp)
				for _, e := range resp.Items {
					fmt.Printf("id=%d workflow=%d status=%s started=%s duration=%dms\n",
						e.ID, e.WorkflowID, e.Status, e.StartedAt, e.DurationMs)
				}
				fmt.Printf("total=%d\n", resp.Total)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&workflowID, "workflow", 0, "filter by workflow ID")
	cmd.Flags().StringVar(&status, "status", "", "filter by status (running|paused|success|failed|cancelled)")
	cmd.Flags().IntVar(&page, "page", 1, "page number")
	cmd.Flags().IntVar(&pageSize, "page-size", 20, "page size")
	return cmd
}

func newExecutionGetCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "get",
		Short: "Get execution detail including metadata (params and node-extracted data)",
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			data, err := do(cmd.Context(), http.MethodGet,
				"/executions/"+strconv.FormatInt(id, 10), nil, nil)
			if err != nil {
				return fail("get execution", err, false)
			}
			printData(data, func() {
				var e executionJSON
				_ = json.Unmarshal(data, &e)
				fmt.Printf("id=%d workflow=%d status=%s trigger=%s\n", e.ID, e.WorkflowID, e.Status, e.Trigger)
				fmt.Printf("started=%s completed=%s duration=%dms\n", e.StartedAt, e.CompletedAt, e.DurationMs)
				if e.ErrorMessage != "" {
					fmt.Printf("error=%s (node=%s)\n", e.ErrorMessage, e.ErrorNodeID)
				}
				if len(e.Metadata) > 0 {
					buf, _ := json.MarshalIndent(e.Metadata, "", "  ")
					fmt.Printf("metadata=%s\n", buf)
				}
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	return cmd
}

func newExecutionNodesCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "nodes",
		Short: "List node statuses and outputs (return data) of an execution",
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			data, err := do(cmd.Context(), http.MethodGet,
				"/executions/"+strconv.FormatInt(id, 10)+"/nodes", nil, nil)
			if err != nil {
				return fail("list execution nodes", err, false)
			}
			printData(data, func() {
				var nodes []executionNodeJSON
				_ = json.Unmarshal(data, &nodes)
				for _, n := range nodes {
					dur := ""
					if n.DurationMs != nil {
						dur = fmt.Sprintf(" %dms", *n.DurationMs)
					}
					fmt.Printf("%s (%s): %s%s\n", n.NodeID, n.NodeName, n.Status, dur)
					if n.Output != "" {
						fmt.Printf("  output: %s\n", n.Output)
					}
					if n.Error != "" {
						fmt.Printf("  error: %s\n", n.Error)
					}
				}
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	return cmd
}

func newExecutionLogsCmd() *cobra.Command {
	var id int64
	var nodeID, level string
	var limit, offset int
	var beforeID, afterID int64
	cmd := &cobra.Command{
		Use:   "logs",
		Short: "Query execution logs, optionally filtered by node and level",
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			q := url.Values{}
			if nodeID != "" {
				q.Set("node_id", nodeID)
			}
			if level != "" {
				q.Set("level", level)
			}
			q.Set("limit", strconv.Itoa(limit))
			q.Set("offset", strconv.Itoa(offset))
			// 游标分页（与 offset 二选一，服务端以游标优先）：
			// --before-id N 取 id<N 的更早日志，--after-id N 取 id>N 的新日志（补缺口）
			if beforeID > 0 {
				q.Set("before_id", strconv.FormatInt(beforeID, 10))
			}
			if afterID > 0 {
				q.Set("after_id", strconv.FormatInt(afterID, 10))
				if offset == 0 {
					q.Set("order", "asc")
				}
			}

			data, err := do(cmd.Context(), http.MethodGet,
				"/executions/"+strconv.FormatInt(id, 10)+"/logs", q, nil)
			if err != nil {
				return fail("get execution logs", err, false)
			}
			printData(data, func() {
				// 服务端返回 {items: [...], total: N}
				var resp struct {
					Logs  []executionLogJSON `json:"items"`
					Total int                `json:"total"`
				}
				if json.Unmarshal(data, &resp) != nil || resp.Logs == nil {
					var logs []executionLogJSON
					_ = json.Unmarshal(data, &logs)
					resp.Logs = logs
				}
				for _, l := range resp.Logs {
					where := l.NodeName
					if where == "" {
						where = l.NodeID
					}
					if l.StepName != "" {
						where += "/" + l.StepName
					}
					fmt.Printf("[%s] %-5s %s %s\n", l.Time, l.Level, where, l.Message)
				}
				if resp.Total > 0 {
					fmt.Printf("total=%d (use --limit/--offset to page)\n", resp.Total)
				}
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&nodeID, "node", "", "filter by node ID")
	cmd.Flags().StringVar(&level, "level", "", "filter by level (debug|info|warn|error|fatal)")
	cmd.Flags().IntVar(&limit, "limit", 200, "max logs to return")
	cmd.Flags().IntVar(&offset, "offset", 0, "offset for paging")
	cmd.Flags().Int64Var(&beforeID, "before-id", 0, "cursor: only logs with id < before-id (older page)")
	cmd.Flags().Int64Var(&afterID, "after-id", 0, "cursor: only logs with id > after-id (fill gap)")
	return cmd
}

func newExecutionContinueCmd() *cobra.Command {
	var id int64
	var file string
	var follow bool
	var noRun bool
	var from string
	cmd := &cobra.Command{
		Use:   "continue",
		Short: "Continue a finished execution, optionally adding/modifying nodes via a new workflow YAML",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema("execution continue") {
				return nil
			}
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			// --from：先把指定节点及其全部下游重置为未执行态，再走正常续跑流程
			// （可叠加 --file 修改被重置节点的配置，实现「从某节点改参重跑」）。
			// --from 支持多值逗号分隔：--from A,B,C 批量重置（并集去重）。
			if from != "" {
				nodeIDs := strings.Split(from, ",")
				payload := map[string]interface{}{"node_ids": nodeIDs}
				data, err := do(cmd.Context(), http.MethodPost,
					"/executions/"+strconv.FormatInt(id, 10)+"/reset-from-node",
					nil, payload)
				if err != nil {
					return fmt.Errorf("reset from nodes %s failed: %w", from, err)
				}
				var resetResp struct {
					ResetNodes []string `json:"resetNodes"`
				}
				_ = json.Unmarshal(data, &resetResp)
				fmt.Printf("已重置 %d 个节点（含下游）：%v\n", len(resetResp.ResetNodes), resetResp.ResetNodes)
				// --from + --no-run（无 --file）：仅重置不执行，直接返回
				// （--no-run 带 --file 时继续走下方快照更新流程）
				if noRun && file == "" {
					fmt.Println("--no-run：仅重置，未执行（之后用 continue 触发重跑）")
					return nil
				}
			}
			if noRun && file == "" {
				return fmt.Errorf("--no-run requires --file: 仅更新快照必须提供新 YAML")
			}
			if noRun && follow {
				return fmt.Errorf("--follow cannot be combined with --no-run: 不执行时没有日志可跟随")
			}

			body := map[string]interface{}{}
			if file != "" {
				raw, err := readFileOrStdin(file)
				if err != nil {
					return fmt.Errorf("failed to read workflow YAML: %w", err)
				}
				body["yaml"] = string(raw)
			}
			if noRun {
				body["run"] = false
			}

			// 续跑计划可见性：SUCCESS 跳过，FAILED/CANCELLED 重跑，快照里有但
			// 尚未产生执行记录的节点为**新增**（之前新增被误并入"重跑 0 个"）。
			// 打印意图让用户知道会发生什么。
			if !noRun {
				if nodesData, err := do(cmd.Context(), http.MethodGet,
					"/executions/"+strconv.FormatInt(id, 10)+"/nodes", nil, nil); err == nil {
					var nodes []executionNodeJSON
					if json.Unmarshal(nodesData, &nodes) == nil {
						skip, rerun := 0, []string{}
						run := map[string]bool{}
						for _, n := range nodes {
							run[n.NodeID] = true
							if n.Status == "success" {
								skip++
							} else {
								rerun = append(rerun, fmt.Sprintf("%s(%s)", n.NodeID, n.Status))
							}
						}
						newNodes := snapshotNodeIDs(cmd.Context(), id, run)
						switch {
						case len(newNodes) > 0 && len(rerun) > 0:
							fmt.Printf("续跑计划：跳过 %d 个已成功节点，重跑 %d 个失败/未完成节点 %v，新增执行 %d 个节点 %v\n",
								skip, len(rerun), rerun, len(newNodes), newNodes)
						case len(newNodes) > 0:
							fmt.Printf("续跑计划：跳过 %d 个已成功节点，新增执行 %d 个节点 %v\n",
								skip, len(newNodes), newNodes)
						default:
							fmt.Printf("续跑计划：跳过 %d 个已成功节点，重跑 %d 个失败/未完成节点 %v\n",
								skip, len(rerun), rerun)
						}
					}
				}
			}

			data, err := do(cmd.Context(), http.MethodPost,
				"/executions/"+strconv.FormatInt(id, 10)+"/continue", nil, body)
			if err != nil {
				return fail("continue execution", err, false)
			}
			printData(data, func() {
				if noRun {
					fmt.Printf("Updated execution snapshot id=%d (not running; continue later without --file to run)", id)
					fmt.Println()
				} else {
					fmt.Printf("Continued execution id=%d\n", id)
				}
			})

			if follow {
				return followExecution(cmd.Context(), id)
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().StringVar(&file, "file", "", "new workflow YAML ('-' for stdin) to update the graph before continuing; successful nodes are skipped, failed/cancelled/unrun nodes (re)execute")
	cmd.Flags().BoolVar(&follow, "follow", false, "follow the SSE log stream until the execution finishes")
	cmd.Flags().BoolVar(&noRun, "no-run", false, "only update the execution snapshot (requires --file), do not run; continue later without --file to execute the new nodes")
	cmd.Flags().StringVar(&from, "from", "", "reset the given node and all its downstream to un-executed before continuing (从指定节点开始重跑；叠加 --no-run 时仅重置不执行)")
	return cmd
}

// newExecutionPauseCmd 暂停运行中的执行实例（层边界暂停：当前并发层节点执行完后挂起）
func newExecutionPauseCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "pause",
		Short: "Pause a running execution (takes effect at the next layer boundary; running nodes are not interrupted)",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema("execution pause") {
				return nil
			}
			if id <= 0 {
				return fmt.Errorf("--id is required. Run `flowx-studio execution pause --schema` for the parameter contract")
			}

			data, err := do(cmd.Context(), http.MethodPost,
				"/executions/"+strconv.FormatInt(id, 10)+"/pause", nil, nil)
			if err != nil {
				return fail("pause execution", err, false)
			}
			printData(data, func() {
				fmt.Printf("Paused execution id=%d\n", id)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	return cmd
}

// newExecutionResumeCmd 恢复已暂停的执行实例（仅 server 内存中仍存活的实例可恢复）
func newExecutionResumeCmd() *cobra.Command {
	var id int64
	var follow bool
	cmd := &cobra.Command{
		Use:   "resume",
		Short: "Resume a paused execution",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema("execution resume") {
				return nil
			}
			if id <= 0 {
				return fmt.Errorf("--id is required. Run `flowx-studio execution resume --schema` for the parameter contract")
			}

			data, err := do(cmd.Context(), http.MethodPost,
				"/executions/"+strconv.FormatInt(id, 10)+"/resume", nil, nil)
			if err != nil {
				return fail("resume execution", err, false)
			}
			printData(data, func() {
				fmt.Printf("Resumed execution id=%d\n", id)
			})

			if follow {
				return followExecution(cmd.Context(), id)
			}
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().BoolVar(&follow, "follow", false, "follow the SSE log stream until the execution finishes")
	return cmd
}

// newExecutionCancelCmd 取消执行实例：终止运行中节点进程，执行置为 cancelled
func newExecutionCancelCmd() *cobra.Command {
	var id int64
	cmd := &cobra.Command{
		Use:   "cancel",
		Short: "Cancel a running/paused execution (terminates running node processes)",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema("execution cancel") {
				return nil
			}
			if id <= 0 {
				return fmt.Errorf("--id is required. Run `flowx-studio execution cancel --schema` for the parameter contract")
			}

			data, err := do(cmd.Context(), http.MethodPost,
				"/executions/"+strconv.FormatInt(id, 10)+"/cancel", nil, nil)
			if err != nil {
				return fail("cancel execution", err, false)
			}
			printData(data, func() {
				fmt.Printf("Cancelled execution id=%d\n", id)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	return cmd
}

// snapshotNodeIDs 从执行快照 YAML 里解析节点 ID 集合，返回「快照里有、
// 但尚无执行记录」的新增节点（run 为已产生执行记录的节点集合）。
// 快照拿不到（老执行/接口失败）时返回空切片，调用方回退到两分类输出。
func snapshotNodeIDs(ctx context.Context, execID int64, run map[string]bool) []string {
	data, err := do(ctx, http.MethodGet,
		"/executions/"+strconv.FormatInt(execID, 10)+"/yaml", nil, nil)
	if err != nil {
		return nil
	}
	var resp struct {
		YAML        string `json:"yaml"`
		HasSnapshot bool   `json:"hasSnapshot"`
	}
	if json.Unmarshal(data, &resp) != nil || !resp.HasSnapshot {
		return nil
	}
	var doc struct {
		Nodes map[string]json.RawMessage `yaml:"Nodes"`
	}
	if yaml.Unmarshal([]byte(resp.YAML), &doc) != nil || len(doc.Nodes) == 0 {
		return nil
	}
	var out []string
	for nid := range doc.Nodes {
		if !run[nid] {
			out = append(out, nid)
		}
	}
	sort.Strings(out)
	return out
}
