package cli

// snapshot.go 实现 workflow / execution 两侧的 YAML 快照历史命令（任务命名）：
//
//	workflow|execution history     版本时间线（新→旧）
//	workflow|execution show-snap   查看某版本 YAML 原文（可重定向）
//	workflow|execution diff        两版（或 vs 当前活内容）unidiff
//	workflow|execution restore     撤回到指定版本（append-only：追加 source=restore 新版本）
//	workflow|execution undo        = restore 到 current --steps 版
//
// HTTP 契约见 docs/plans/yaml-snapshot-contract.md §5（路径/字段以后端为准）：
//
//	GET  /api/v1/{workflows|executions}/:id/snapshots?page=1&page_size=N&with_stat=true
//	GET  /api/v1/{workflows|executions}/:id/snapshots/:revision
//	GET  /api/v1/{workflows|executions}/:id/snapshots/:revision/diff?against=<rev>
//	POST /api/v1/{workflows|executions}/:id/snapshots/:revision/restore   body {"note":..., "node":...}
//
// CLI 通过 HTTP 调服务端，不依赖后端合并顺序；--json 直接透传服务端 data
// （结构与契约 §5 一致），人读输出按契约 §7 风格。

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// 快照对象类型（同时决定 HTTP 路径前缀与人读文案）。
const (
	snapKindWorkflow  = "workflow"
	snapKindExecution = "execution"

	// sha256 在人读输出里截断展示的字符数（契约 §7.1 示例口径）。
	snapSHAAbbrev = 12
	// 服务端 page_size 上限 100（契约 §5.1）；history --limit 与 undo --steps 都受它约束。
	snapMaxPageSize = 100
)

// snapshotItem 版本列表条目（契约 §5.1 list item；列表不含 yaml 正文）。
type snapshotItem struct {
	Revision  int64         `json:"revision"`
	Source    string        `json:"source"`
	Sha256    string        `json:"sha256"`
	Note      string        `json:"note"`
	Size      int           `json:"size"`
	CreatedAt string        `json:"createdAt"`
	DiffStat  *snapshotStat `json:"diffStat,omitempty"`
}

// snapshotStat 行级 diff 统计（契约 DiffStat）。
type snapshotStat struct {
	Added   int `json:"added"`
	Removed int `json:"removed"`
}

// snapshotDetail 单版详情（get 响应，含 yaml 正文）。
type snapshotDetail struct {
	Revision  int64  `json:"revision"`
	Source    string `json:"source"`
	Sha256    string `json:"sha256"`
	Note      string `json:"note"`
	Size      int    `json:"size"`
	CreatedAt string `json:"createdAt"`
	YAML      string `json:"yaml"`
}

// diffResultJSON diff 响应（契约 §5.1 DiffResult）。
type diffResultJSON struct {
	FromRevision int64         `json:"fromRevision"`
	ToRevision   int64         `json:"toRevision"`
	FromSha256   string        `json:"fromSha256"`
	ToSha256     string        `json:"toSha256"`
	DiffStat     *snapshotStat `json:"diffStat"`
	Diff         string        `json:"diff"`
	Truncated    bool          `json:"truncated"`
}

// restoreResultJSON restore 响应（workflow：id/restored/deduped/revision；
// execution 另有 executionId/resetNodes，契约 §5.1/§5.2）。
type restoreResultJSON struct {
	ID          int64    `json:"id,omitempty"`
	ExecutionID int64    `json:"executionId,omitempty"`
	Restored    bool     `json:"restored"`
	Deduped     bool     `json:"deduped"`
	Revision    int64    `json:"revision"`
	ResetNodes  []string `json:"resetNodes,omitempty"`
}

// addSnapshotCommands 把五个快照子命令挂到 workflow / execution 命令组。
func addSnapshotCommands(cmd interface {
	AddCommand(...*cobra.Command)
}, kind string) {
	cmd.AddCommand(
		newSnapHistoryCmd(kind),
		newSnapShowCmd(kind),
		newSnapDiffCmd(kind),
		newSnapRestoreCmd(kind),
		newSnapUndoCmd(kind),
	)
}

// snapBasePath 对象的快照集合路径前缀：/{workflows|executions}/:id/snapshots。
func snapBasePath(kind string, id int64) string {
	return "/" + kind + "s/" + strconv.FormatInt(id, 10) + "/snapshots"
}

// snapIDArg 校验并格式化对象 ID。
func snapIDArg(id int64) (string, error) {
	if id <= 0 {
		return "", fmt.Errorf("--id is required")
	}
	return strconv.FormatInt(id, 10), nil
}

// newSnapHistoryCmd `history`：版本时间线（新→旧），--limit 即 page_size（page=1）。
func newSnapHistoryCmd(kind string) *cobra.Command {
	var id int64
	var limit int
	cmd := &cobra.Command{
		Use:   "history",
		Short: "List YAML snapshot history of the " + kind + " (newest first)",
		RunE: func(cmd *cobra.Command, args []string) error {
			idStr, err := snapIDArg(id)
			if err != nil {
				return err
			}
			if limit <= 0 {
				return fmt.Errorf("--limit must be >= 1")
			}
			if limit > snapMaxPageSize {
				// 服务端 page_size 上限 100，主动夹住避免 400。
				limit = snapMaxPageSize
			}
			q := url.Values{}
			q.Set("page", "1")
			q.Set("page_size", strconv.Itoa(limit))
			q.Set("with_stat", "true")

			data, err := do(cmd.Context(), http.MethodGet, snapBasePath(kind, id), q, nil)
			if err != nil {
				return translateSnapErr(fmt.Sprintf("list %s snapshots", kind), err)
			}
			printData(data, func() {
				var p struct {
					Items []snapshotItem `json:"items"`
					Total int            `json:"total"`
				}
				_ = json.Unmarshal(data, &p)
				fmt.Printf("Snapshots of %s %s (total %d):\n", kind, idStr, p.Total)
				rows := make([][]string, 0, len(p.Items))
				for _, it := range p.Items {
					stat := "(first)"
					if it.DiffStat != nil {
						stat = fmt.Sprintf("+%d/-%d", it.DiffStat.Added, it.DiffStat.Removed)
					}
					rows = append(rows, []string{
						strconv.FormatInt(it.Revision, 10),
						it.Source,
						abbrevSHA(it.Sha256),
						strconv.Itoa(it.Size),
						formatSnapTime(it.CreatedAt),
						stat,
						it.Note,
					})
				}
				printTable(
					[]string{"rev", "source", "sha256", "size", "created", "stat", "note"},
					rows)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, kind+" ID (required)")
	cmd.Flags().IntVar(&limit, "limit", 50, "max entries to show (newest first, capped at 100)")
	return cmd
}

// newSnapShowCmd `show-snap`：单版详情。人读模式下 YAML 原文直出 stdout
//（可 `> snap.yaml` 重定向），元信息走 stderr；--json 输出契约 §5.1 get 结构。
func newSnapShowCmd(kind string) *cobra.Command {
	var id int64
	var rev int64
	cmd := &cobra.Command{
		Use:   "show-snap",
		Short: "Print the YAML content of one snapshot revision",
		RunE: func(cmd *cobra.Command, args []string) error {
			idStr, err := snapIDArg(id)
			if err != nil {
				return err
			}
			if rev <= 0 {
				return fmt.Errorf("--rev is required and must be >= 1")
			}
			data, err := do(cmd.Context(), http.MethodGet,
				snapBasePath(kind, id)+"/"+strconv.FormatInt(rev, 10), nil, nil)
			if err != nil {
				return translateSnapErr(fmt.Sprintf("read %s %s snapshot rev %d", kind, idStr, rev), err)
			}
			printData(data, func() {
				var d snapshotDetail
				_ = json.Unmarshal(data, &d)
				line := fmt.Sprintf("snapshot rev %d of %s %s: source=%s sha256=%s size=%d created=%s",
					d.Revision, kind, idStr, d.Source, abbrevSHA(d.Sha256), d.Size, d.CreatedAt)
				if d.Note != "" {
					line += " note=" + d.Note
				}
				fmt.Fprintln(os.Stderr, line)
				fmt.Print(d.YAML)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, kind+" ID (required)")
	cmd.Flags().Int64Var(&rev, "rev", 0, "snapshot revision (required)")
	return cmd
}

// newSnapDiffCmd `diff`：rev 为基准（from），--against 为比较目标（to）；
// --against 缺省 = 与对象当前活内容比较（服务端语义，契约 §5.1）。
// 人读模式 unidiff 直出 stdout；--json 输出 DiffResult。
func newSnapDiffCmd(kind string) *cobra.Command {
	var id int64
	var rev, against int64
	var context int
	cmd := &cobra.Command{
		Use:   "diff",
		Short: "Diff one snapshot revision against another revision (or the current live content)",
		RunE: func(cmd *cobra.Command, args []string) error {
			idStr, err := snapIDArg(id)
			if err != nil {
				return err
			}
			if rev <= 0 {
				return fmt.Errorf("--rev is required and must be >= 1")
			}
			if cmd.Flags().Changed("against") && against <= 0 {
				return fmt.Errorf("--against must be >= 1 (omit it to diff against the current live content)")
			}
			if context < 0 || context > 10 {
				return fmt.Errorf("--context must be within 0..10")
			}
			q := url.Values{}
			if cmd.Flags().Changed("against") {
				q.Set("against", strconv.FormatInt(against, 10))
			}
			q.Set("context", strconv.Itoa(context))

			data, err := do(cmd.Context(), http.MethodGet,
				snapBasePath(kind, id)+"/"+strconv.FormatInt(rev, 10)+"/diff", q, nil)
			if err != nil {
				return translateSnapErr(fmt.Sprintf("diff %s %s snapshot rev %d", kind, idStr, rev), err)
			}
			printData(data, func() {
				var d diffResultJSON
				_ = json.Unmarshal(data, &d)
				if d.Truncated {
					stat := "(?)"
					if d.DiffStat != nil {
						stat = fmt.Sprintf("+%d/-%d", d.DiffStat.Added, d.DiffStat.Removed)
					}
					fmt.Printf("Diff too large to render (truncated); stats only: %s\n", stat)
					return
				}
				if strings.TrimSpace(d.Diff) == "" {
					fmt.Println("No differences")
					return
				}
				fmt.Print(d.Diff)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, kind+" ID (required)")
	cmd.Flags().Int64Var(&rev, "rev", 0, "base revision to diff from (required)")
	cmd.Flags().Int64Var(&against, "against", 0, "target revision to diff against (omit = compare with current live content)")
	cmd.Flags().IntVar(&context, "context", 3, "context lines around each hunk (0..10)")
	return cmd
}

// newSnapRestoreCmd `restore`：撤回到指定版本。append-only：服务端追加一条
// source=restore 的新版本，不物理回滚版本链。execution 侧支持 --node 覆盖
// 自动计算的 reset 起点；running/pending/paused 的执行被服务端 409 拒绝。
func newSnapRestoreCmd(kind string) *cobra.Command {
	var id int64
	var rev int64
	var node, note string
	var yes bool
	cmd := &cobra.Command{
		Use:   "restore",
		Short: "Restore the " + kind + " to a snapshot revision (appends a new version, non-destructive)",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema(kind + " restore") {
				return nil
			}
			idStr, err := snapIDArg(id)
			if err != nil {
				return err
			}
			if rev <= 0 {
				return fmt.Errorf("--rev is required and must be >= 1")
			}
			proceed, err := confirmRestore(fmt.Sprintf("Restore %s %s to revision %d? (a new version with source=restore will be appended)", kind, idStr, rev), yes)
			if err != nil {
				return err
			}
			if !proceed {
				fmt.Fprintln(os.Stderr, "Cancelled.")
				return nil
			}
			data, err := postSnapRestore(cmd.Context(), kind, id, rev, note, node)
			if err != nil {
				return translateSnapErr(fmt.Sprintf("restore %s %s to rev %d", kind, idStr, rev), err)
			}
			printData(data, func() {
				var r restoreResultJSON
				_ = json.Unmarshal(data, &r)
				if r.Deduped {
					fmt.Printf("Content identical to rev %d; no new version recorded\n", rev)
					return
				}
				if kind == snapKindExecution {
					if len(r.ResetNodes) > 0 {
						fmt.Printf("Restored execution %s to rev %d (new revision %d); reset %d nodes: %s\n",
							idStr, rev, r.Revision, len(r.ResetNodes), strings.Join(r.ResetNodes, " "))
					} else {
						fmt.Printf("Restored execution %s to rev %d (new revision %d); no nodes needed reset\n",
							idStr, rev, r.Revision)
					}
					return
				}
				fmt.Printf("Restored workflow %s to rev %d (new revision %d, source=restore)\n", idStr, rev, r.Revision)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, kind+" ID (required)")
	cmd.Flags().Int64Var(&rev, "rev", 0, "snapshot revision to restore (required)")
	cmd.Flags().StringVar(&note, "note", "", "optional note recorded with the restore version")
	cmd.Flags().BoolVar(&yes, "yes", false, "skip confirmation prompt (required in non-interactive shells)")
	if kind == snapKindExecution {
		cmd.Flags().StringVar(&node, "node", "", "override the auto-computed reset start node (execution only; the node and its downstream are reset)")
	}
	return cmd
}

// newSnapUndoCmd `undo`：= restore 到 current --steps 版（按时间线位置取目标，
// revision 空洞安全）。恢复后服务端追加 source=restore 新版本，因此连续 undo
// 即逐步回退（"撤回的撤回"天然成立）。
func newSnapUndoCmd(kind string) *cobra.Command {
	var id int64
	var steps int
	var note string
	var yes bool
	cmd := &cobra.Command{
		Use:   "undo",
		Short: "Undo recent changes: restore to the snapshot N steps before the latest (default 1)",
		RunE: func(cmd *cobra.Command, args []string) error {
			if maybePrintSchema(kind + " undo") {
				return nil
			}
			idStr, err := snapIDArg(id)
			if err != nil {
				return err
			}
			if steps <= 0 {
				return fmt.Errorf("--steps must be >= 1")
			}
			if steps > snapMaxPageSize-1 {
				return fmt.Errorf("--steps must be <= %d (server page_size cap)", snapMaxPageSize-1)
			}
			current, target, err := resolveUndoTarget(cmd.Context(), kind, id, steps)
			if err != nil {
				return translateSnapErr(fmt.Sprintf("resolve undo target of %s %s", kind, idStr), err)
			}
			proceed, err := confirmRestore(fmt.Sprintf("Undo %d step(s): restore %s %s from rev %d back to rev %d?",
				steps, kind, idStr, current.Revision, target.Revision), yes)
			if err != nil {
				return err
			}
			if !proceed {
				fmt.Fprintln(os.Stderr, "Cancelled.")
				return nil
			}
			data, err := postSnapRestore(cmd.Context(), kind, id, target.Revision, note, "")
			if err != nil {
				return translateSnapErr(fmt.Sprintf("undo %s %s", kind, idStr), err)
			}
			printData(data, func() {
				var r restoreResultJSON
				_ = json.Unmarshal(data, &r)
				if r.Deduped {
					fmt.Printf("Content identical to rev %d; no new version recorded\n", target.Revision)
					return
				}
				if kind == snapKindExecution {
					if len(r.ResetNodes) > 0 {
						fmt.Printf("Restored execution %s to rev %d (undo %d step(s) from rev %d, new revision %d); reset %d nodes: %s\n",
							idStr, target.Revision, steps, current.Revision, r.Revision, len(r.ResetNodes), strings.Join(r.ResetNodes, " "))
					} else {
						fmt.Printf("Restored execution %s to rev %d (undo %d step(s) from rev %d, new revision %d); no nodes needed reset\n",
							idStr, target.Revision, steps, current.Revision, r.Revision)
					}
					return
				}
				fmt.Printf("Restored workflow %s to rev %d (undo %d step(s) from rev %d, new revision %d, source=restore)\n",
					idStr, target.Revision, steps, current.Revision, r.Revision)
			})
			return nil
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, kind+" ID (required)")
	cmd.Flags().IntVar(&steps, "steps", 1, "number of versions to go back from the latest")
	cmd.Flags().StringVar(&note, "note", "", "optional note recorded with the restore version")
	cmd.Flags().BoolVar(&yes, "yes", false, "skip confirmation prompt (required in non-interactive shells)")
	return cmd
}

// postSnapRestore 调 restore 端点。note/node 为空时不携带对应字段。
func postSnapRestore(ctx context.Context, kind string, id, rev int64, note, node string) (json.RawMessage, error) {
	body := map[string]interface{}{}
	if note != "" {
		body["note"] = note
	}
	if kind == snapKindExecution && node != "" {
		body["node"] = node
	}
	return do(ctx, http.MethodPost,
		snapBasePath(kind, id)+"/"+strconv.FormatInt(rev, 10)+"/restore", nil, body)
}

// resolveUndoTarget 取快照时间线上 current（最新一版）与回退 steps 步的目标版。
// 列表按新→旧排序，按**位置**取目标（revision 剪枝后存在空洞，不能做数值减法）。
func resolveUndoTarget(ctx context.Context, kind string, id int64, steps int) (current, target *snapshotItem, err error) {
	q := url.Values{}
	q.Set("page", "1")
	q.Set("page_size", strconv.Itoa(steps+1)) // 最新一版 + 回退 steps 步
	data, err := do(ctx, http.MethodGet, snapBasePath(kind, id), q, nil)
	if err != nil {
		return nil, nil, err
	}
	var p struct {
		Items []snapshotItem `json:"items"`
		Total int            `json:"total"`
	}
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, nil, fmt.Errorf("failed to parse snapshot list: %w", err)
	}
	if len(p.Items) <= steps {
		return nil, nil, fmt.Errorf(
			"cannot undo %d step(s): %s %d has only %d snapshot(s) on the timeline",
			steps, kind, id, len(p.Items))
	}
	return &p.Items[0], &p.Items[steps], nil
}

// translateSnapErr 把快照接口的常见 HTTP 错误码翻译成可操作的人话（契约 §5.3）。
func translateSnapErr(action string, err error) error {
	ae, ok := err.(*APIError)
	if !ok {
		return err
	}
	switch ae.Status {
	case http.StatusBadRequest:
		return fmt.Errorf("failed to %s: %s (400 invalid request: check --rev/--against values, or the old YAML no longer passes current validation)", action, ae.Message)
	case http.StatusNotFound:
		return fmt.Errorf("failed to %s: %s (404 not found: the object/revision does not exist, or the object predates snapshot support and has no history)", action, ae.Message)
	case http.StatusConflict:
		return fmt.Errorf("failed to %s: %s (409 conflict: executions running/pending/paused refuse restore — cancel or wait for completion; for workflows this means the content changed concurrently, re-fetch and retry)", action, ae.Message)
	}
	return fmt.Errorf("failed to %s: %s (HTTP %d)", action, ae.Message, ae.Status)
}

// abbrevSHA sha256 截断展示（契约 §7.1 的 sha256(12) 口径）。
func abbrevSHA(sha string) string {
	if len(sha) <= snapSHAAbbrev {
		return sha
	}
	return sha[:snapSHAAbbrev] + "…"
}

// formatSnapTime RFC3339 → "2006-01-02 15:04:05"；解析失败原样返回。
func formatSnapTime(s string) string {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.Format("2006-01-02 15:04:05")
	}
	return s
}

// snapStdinIsTTY 供测试注入；默认探测 os.Stdin 是否交互终端。
var snapStdinIsTTY = func() bool {
	fi, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return fi.Mode()&os.ModeCharDevice != 0
}

// snapStdinReader 供测试注入确认输入源。
var snapStdinReader = bufio.NewReader(os.Stdin)

// confirmRestore restore/undo 的确认闸门：
//   - --yes：直接放行；
//   - 交互终端：stderr 提示，输入 y/yes 放行，其余取消；
//   - 非交互（非终端，或终端但读不到输入如 /dev/null、EOF）：拒绝执行，
//     要求显式 --yes —— 静默取消会让自动化调用方误以为成功。
//
// 返回 (false, nil) 表示用户明确取消（调用方打印 Cancelled 后正常退出）。
func confirmRestore(prompt string, yes bool) (bool, error) {
	if yes {
		return true, nil
	}
	if !snapStdinIsTTY() {
		return false, fmt.Errorf("refusing to proceed without --yes (stdin is not an interactive terminal; add --yes to confirm)")
	}
	fmt.Fprintf(os.Stderr, "%s [y/N]: ", prompt)
	line, err := snapStdinReader.ReadString('\n')
	if err != nil && strings.TrimSpace(line) == "" {
		// EOF / 读失败（如 stdin 被重定向到 /dev/null）＝无人值守，要求显式 --yes
		return false, fmt.Errorf("refusing to proceed without --yes (no confirmation input available; add --yes to confirm)")
	}
	line = strings.TrimSpace(strings.ToLower(line))
	return line == "y" || line == "yes", nil
}
