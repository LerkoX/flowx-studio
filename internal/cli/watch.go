package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/spf13/cobra"
)

// ExitCodeError 让命令以指定退出码结束，且不打印 "Error: ..." 噪声
// （watch 已经把结论打印到 stdout，重复报错反而混淆 Agent 判断）。
type ExitCodeError struct {
	Code int
	Msg  string
}

func (e *ExitCodeError) Error() string { return e.Msg }

// watch 退出码约定（与 SKILL 中的监控纪律对应）
const (
	watchExitOK      = 0 // 成功
	watchExitFailed  = 2 // 有节点失败 / 执行失败（已打印节点名与原因）
	watchExitTimeout = 3 // --timeout 到点仍在跑
	watchExitStalled = 4 // --stall-timeout 内零进展（疑似卡死）
	watchExitPartial = 5 // 执行已终结但仍有节点从未执行（pending 残留）
)

// sseEvent 解析出的单条 SSE 事件
type sseEvent struct {
	Name string
	Data map[string]interface{}
	Raw  string
}

// newExecutionWatchCmd 实时跟踪一次执行：SSE 事件驱动，失败秒级报警。
//
// 为什么需要它（2026-12-08 复盘）：此前监控靠 `execution nodes` 轮询，
// 引擎是 fail-fast——任意节点失败后整轮立即结束，未跑节点永远停留 pending，
// 轮询方看到 "pending" 会误以为仍在排队，从而空等十几分钟；失败的节点往往
// 还是监控者没盯着的那一个（如过期的组件装配节点）。
// watch 订阅服务端 SSE，直接收到 node_complete(status=failed, error=...) 与
// execution.completed，失败当帧即可打印并退出。
func newExecutionWatchCmd() *cobra.Command {
	var id int64
	var allLogs bool
	var quiet bool
	var stallTimeout, timeout time.Duration
	var jsonLines bool
	var maxReconnect int

	cmd := &cobra.Command{
		Use:   "watch",
		Short: "Stream an execution's node transitions and failures in real time (SSE)",
		Long: `Stream an execution's node transitions and failures in real time.

Exit codes: 0 success · 2 failed (node names + reason printed) · 3 timeout · 4 stalled · 5 finished-with-pending.

Examples:
  flowx-studio execution watch --id 2237
  flowx-studio execution watch --id 2237 --follow-logs      # 全量日志
  flowx-studio execution watch --id 2237 --json             # 逐事件 JSON 行`,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveExecutionID(cmd.Context(), id)
			if err != nil {
				return err
			}
			id = resolvedID
			w := &execWatcher{
				id:           id,
				allLogs:      allLogs,
				quiet:        quiet,
				stallTimeout: stallTimeout,
				timeout:      timeout,
				jsonLines:    jsonLines,
				maxReconnect: maxReconnect,
				nodeNames:    map[string]string{},
				baseStatus:   map[string]string{},
				failedNodes:  map[string]string{},
				running:      map[string]bool{},
			}
			return w.run(cmd.Context())
		},
	}
	cmd.Flags().Int64Var(&id, "id", 0, "execution ID (default: pinned execution)")
	cmd.Flags().BoolVar(&allLogs, "follow-logs", false, "print every log line (default: only warn/error)")
	cmd.Flags().BoolVar(&quiet, "quiet", false, "print only node transitions of interest, failures and the final result")
	cmd.Flags().DurationVar(&stallTimeout, "stall-timeout", 5*time.Minute, "warn and exit 4 when no progress event arrives within this window (0 disables)")
	cmd.Flags().DurationVar(&timeout, "timeout", 0, "exit 3 after this duration regardless of state (0 = unlimited)")
	cmd.Flags().BoolVar(&jsonLines, "json", false, "emit one JSON object per event instead of human-readable lines")
	cmd.Flags().IntVar(&maxReconnect, "max-reconnect", 5, "max SSE reconnect attempts on dropped connection")
	return cmd
}

type execWatcher struct {
	id           int64
	allLogs      bool
	quiet        bool
	stallTimeout time.Duration
	timeout      time.Duration
	jsonLines    bool
	maxReconnect int

	nodeNames   map[string]string // node_id -> node_name（基线快照填充）
	baseStatus  map[string]string // node_id -> 基线状态（过滤回放事件用）
	failedNodes map[string]string // node_id -> error
	pendingIDs  []string          // 基线时仍为 pending 的节点（执行终结后即“从未执行”）
	running     map[string]bool
	lastLogID   int64
	stallWarned bool
	progress    time.Time // 最近一次“有进展”的事件时间
	eventCount  int64     // 本次 watch 收到的事件总数（心跳输出用）
}

func (w *execWatcher) out(format string, a ...interface{}) {
	if w.jsonLines {
		return
	}
	fmt.Printf("%s "+format+"\n", append([]interface{}{time.Now().Format("15:04:05")}, a...)...)
}

func (w *execWatcher) emitJSON(kind, node, status, msg string) {
	if !w.jsonLines {
		return
	}
	obj := map[string]interface{}{
		"ts":     time.Now().Format(time.RFC3339),
		"kind":   kind,
		"exec":   w.id,
		"node":   node,
		"status": status,
	}
	if msg != "" {
		obj["message"] = msg
	}
	buf, _ := json.Marshal(obj)
	fmt.Println(string(buf))
}

func (w *execWatcher) run(ctx context.Context) error {
	// 1) 基线：拉一次执行详情 + 节点表。既用于把 node_id 映射成可读名字，
	//    也用于"执行早已结束"的场景（此时 SSE 只回放历史日志，不会有终止事件）
	execStatus, err := w.loadBaseline(ctx)
	if err != nil {
		return fail("watch execution", err, false)
	}
	if done, err := w.reportTerminal(execStatus); done {
		return err
	}

	// 2) 订阅 SSE，断线自动重连（带 after_id 补日志缺口）
	if w.timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, w.timeout)
		defer cancel()
	}
	// 监听心跳 + 终态对账：每 60s 主动查一次执行状态。
	// 2026-12-10 复盘：event.Bus 订阅缓冲仅 64 且满时静默丢弃——事件密集期
	// execution.completed 可能被丢 → SSE 不关闭 → watch 永远等不到终态挂死。
	// 对账是对「任何事件丢失」的兜底：终态发生后 ≤60s 内必然发现并收尾。
	hbCtx, hbCancel := context.WithCancel(ctx)
	defer hbCancel()
	heartbeat := time.NewTicker(60 * time.Second)
	hbDone := make(chan struct{})
	defer close(hbDone)
	terminalErr := make(chan error, 1) // 心跳对账发现的终态结论（含退出码）
	go func() {
		for {
			select {
			case <-heartbeat.C:
				status, err := w.loadStatus(hbCtx)
				if err != nil {
					w.out("… 监听中（事件 %d，日志游标 %d，运行中节点：%s）（状态查询失败：%v）",
						atomic.LoadInt64(&w.eventCount), w.lastLogID, w.runningList(), err)
					continue
				}
				if isLiveStatus(status) {
					w.out("… 监听中（事件 %d，日志游标 %d，运行中节点：%s）",
						atomic.LoadInt64(&w.eventCount), w.lastLogID, w.runningList())
					continue
				}
				// 终态对账命中：SSE 终止事件丢失，主动收尾
				w.out("📡 心跳对账：执行已终结（status=%s）——终止事件未到达，主动收尾", status)
				_, _ = w.loadBaseline(hbCtx) // 刷新 failedNodes/pendingIDs 供报告使用
				done, derr := w.reportTerminal(status)
				if done {
					terminalErr <- derr
					hbCancel() // 打断主循环的 SSE 读
					return
				}
			case <-hbDone:
				return
			}
		}
	}()
	defer heartbeat.Stop()

	reconnects := 0
	for {
		// 用 hbCtx（带心跳对账 cancel）：对账发现终态后能立即打断 SSE 读退出，
		// 否则要等 stall 双窗口才收尾（2026-12-10：02:19 对账命中但 02:46 才退出）
		err := w.streamOnce(hbCtx)
		if hbCtx.Err() == context.DeadlineExceeded {
			w.out("⏱  超过 --timeout 仍在运行，退出监控（执行未受影响）")
			return &ExitCodeError{Code: watchExitTimeout, Msg: "watch timeout"}
		}
		if hbCtx.Err() != nil {
			// 心跳对账触发的 cancel：优先返回对账得到的终态结论（保留退出码）
			select {
			case e := <-terminalErr:
				if e == nil {
					return nil
				}
				return e
			default:
			}
			return nil // Ctrl-C 等
		}
		var ece *ExitCodeError
		if errors.As(err, &ece) {
			return ece // 停滞/超时等结论错误必须原样上抛
		}
		if err == errStreamEnded {
			// 服务端在 execution.completed 后主动关闭
			status, gerr := w.loadStatus(ctx)
			if gerr == nil {
				if done, derr := w.reportTerminal(status); done {
					return derr
				}
			}
			return nil
		}
		reconnects++
		if reconnects > w.maxReconnect {
			w.out("🔴 SSE 连续断开 %d 次，放弃监听（执行本身仍在服务端运行）", w.maxReconnect)
			return &ExitCodeError{Code: watchExitStalled, Msg: "sse reconnect exhausted"}
		}
		w.out("🟠 SSE 连接断开，%s 后重连（第 %d/%d 次，after_id=%d）", "2s", reconnects, w.maxReconnect, w.lastLogID)
		select {
		case <-time.After(2 * time.Second):
		case <-ctx.Done():
			return nil
		}
	}
}

var (
	errStreamEnded = fmt.Errorf("stream ended")
	// errStreamStale：连接僵死（90s 无任何字节含 ping）。外层 run 会重连并按
	// after_id 补日志缺口，重连后回放 node_complete(failed)/execution_completed 即可正确收尾。
	errStreamStale = fmt.Errorf("no SSE data for 90s (incl. ping) — connection stale")
)

// loadBaseline 拉执行详情与节点表，打印当前进度并填充 node_id→name
func (w *execWatcher) loadBaseline(ctx context.Context) (string, error) {
	data, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(w.id, 10), nil, nil)
	if err != nil {
		return "", err
	}
	var e executionJSON
	_ = json.Unmarshal(data, &e)

	nd, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(w.id, 10)+"/nodes", nil, nil)
	if err == nil {
		var nodes []executionNodeJSON
		_ = json.Unmarshal(nd, &nodes)
		// 心跳对账会重复调用：重置累积状态，避免 failedNodes/pendingIDs 重复追加
		w.baseStatus = map[string]string{}
		w.failedNodes = map[string]string{}
		w.pendingIDs = nil
		w.running = map[string]bool{}
		counts := map[string]int{}
		for _, n := range nodes {
			name := n.NodeName
			if name == "" {
				name = n.NodeID
			}
			w.nodeNames[n.NodeID] = name
			w.baseStatus[n.NodeID] = n.Status
			counts[n.Status]++
			if n.Status == "failed" {
				w.failedNodes[n.NodeID] = n.Error
			}
			if n.Status == "pending" {
				w.pendingIDs = append(w.pendingIDs, n.NodeID)
			}
		}
		if !w.quiet {
			w.out("📋 基线：%d 成功 / %d 失败 / %d 运行 / %d 等待（status=%s）",
				counts["success"], counts["failed"], counts["running"], counts["pending"], e.Status)
			for nid, msg := range w.failedNodes {
				w.out("🔴 已有失败节点 %s：%s", w.nodeName(nid), firstLine(msg))
			}
		}
	}
	w.progress = time.Now()
	return e.Status, nil
}

func (w *execWatcher) loadStatus(ctx context.Context) (string, error) {
	data, err := do(ctx, http.MethodGet, "/executions/"+strconv.FormatInt(w.id, 10), nil, nil)
	if err != nil {
		return "", err
	}
	var e executionJSON
	_ = json.Unmarshal(data, &e)
	return e.Status, nil
}

// reportTerminal 执行已终结时打印结论并返回对应退出码
func (w *execWatcher) reportTerminal(status string) (bool, error) {
	// 执行终结却仍有 pending 节点：引擎 fail-fast 或本次续跑未包含这些节点。
	// 这是最容易被误读成"还在排队"的状态，必须显式点名（2026-12-08 复盘）
	if len(w.pendingIDs) > 0 && !isLiveStatus(status) {
		names := make([]string, 0, len(w.pendingIDs))
		for _, nid := range w.pendingIDs {
			names = append(names, w.nodeName(nid))
		}
		w.out("🟠 执行已终结（status=%s）但仍有 %d 个节点从未执行：%s",
			status, len(w.pendingIDs), strings.Join(names, ", "))
		w.out("   这些节点不会自己开始——请检查上游是否失败，或本次续跑是否把它们包含在内")
		if status == "success" {
			return true, &ExitCodeError{Code: watchExitPartial, Msg: "execution finished with pending nodes"}
		}
	}
	switch status {
	case "success":
		w.out("🏁 执行 %d 已成功结束", w.id)
		return true, nil
	case "failed":
		if len(w.failedNodes) == 0 {
			w.out("🔴 执行 %d 失败（未取到失败节点明细，请用 execution logs 查看）", w.id)
		} else {
			names := make([]string, 0, len(w.failedNodes))
			for nid := range w.failedNodes {
				names = append(names, fmt.Sprintf("%s(%s)", w.nodeName(nid), firstLine(w.failedNodes[nid])))
			}
			w.out("🔴 执行 %d 失败，失败节点：%s", w.id, strings.Join(names, " | "))
		}
		return true, &ExitCodeError{Code: watchExitFailed, Msg: "execution failed"}
	case "cancelled":
		w.out("⛔ 执行 %d 已取消", w.id)
		return true, &ExitCodeError{Code: watchExitFailed, Msg: "execution cancelled"}
	case "paused":
		w.out("⏸  执行 %d 处于暂停状态（用 execution resume 继续）", w.id)
		return true, nil
	case "running", "pending", "":
		return false, nil
	default:
		w.out("ℹ️  执行 %d 状态=%s", w.id, status)
		return true, nil
	}
}

// isLiveStatus 判断执行是否仍在推进
func isLiveStatus(s string) bool {
	return s == "running" || s == "pending" || s == ""
}

func (w *execWatcher) nodeName(nid string) string {
	if n, ok := w.nodeNames[nid]; ok && n != "" {
		return n
	}
	return nid
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	const max = 220
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

// streamOnce 建立一次 SSE 连接并处理事件，直到连接结束或命中终止事件
func (w *execWatcher) streamOnce(ctx context.Context) error {
	q := url.Values{}
	if w.lastLogID > 0 {
		q.Set("after_id", strconv.FormatInt(w.lastLogID, 10))
	}
	u := baseURL() + "/api/v1/executions/" + strconv.FormatInt(w.id, 10) + "/stream"
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	if tok := authToken(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	// SSE 是长连接：不能沿用 60s 超时的共享 client
	client := &http.Client{}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("stream HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	reader := bufio.NewReader(resp.Body)
	var cur sseEvent
	aliveTimer := time.NewTimer(90 * time.Second) // 服务端每 30s 发 ping
	defer aliveTimer.Stop()

	// 阻塞读放进 goroutine，用 select 做 alive 判定。
	// （2026-12-10 修复：此前 aliveTimer 只 Reset 从不检查 fire，读僵死时 watch 永久
	// 挂死，stall-timeout 也救不了——停滞判定在 handleEvent，读不到事件走不到那。）
	type lineResult struct {
		line string
		err  error
	}
	lineCh := make(chan lineResult, 1) // 缓冲 1：超时退出后读 goroutine 仍可写入不泄漏
	readLine := func() {
		line, rerr := reader.ReadString('\n')
		lineCh <- lineResult{line, rerr}
	}
	go readLine()

	for {
		var lr lineResult
		select {
		case lr = <-lineCh:
		case <-aliveTimer.C:
			return errStreamStale // 90s 无任何字节（含 ping）→ 连接僵死，重连补缺口
		case <-ctx.Done():
			return ctx.Err()
		}
		if lr.err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return errStreamEnded
		}
		atomic.AddInt64(&w.eventCount, 1)
		line := strings.TrimRight(lr.line, "\r\n")
		switch {
		case line == "":
			if cur.Name == "" {
				continue
			}
			done, perr := w.handleEvent(cur)
			cur = sseEvent{}
			if done {
				return errStreamEnded
			}
			if perr != nil {
				return perr
			}
		case strings.HasPrefix(line, "event:"):
			cur.Name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			cur.Raw += strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			var m map[string]interface{}
			if json.Unmarshal([]byte(cur.Raw), &m) == nil {
				cur.Data = m
			}
		case strings.HasPrefix(line, ":"):
			// 注释行（keep-alive）
		}
		if !aliveTimer.Stop() {
			select {
			case <-aliveTimer.C:
			default:
			}
		}
		aliveTimer.Reset(90 * time.Second)
		go readLine() // 读下一行
	}
}

// handleEvent 处理单条事件；done=true 表示命中终止事件
func (w *execWatcher) handleEvent(ev sseEvent) (bool, error) {
	typ := ev.Name
	data := ev.Data
	if s, ok := data["type"].(string); ok && s != "" {
		typ = s // 运行时事件把类型也写进了 data.type
	}
	nodeID, _ := data["node_id"].(string)
	status, _ := data["status"].(string)
	msg, _ := data["message"].(string)

	switch typ {
	case "ping":
		// ping 证明连接活着，但不是进展：仍需走停滞判定（2026-12-10 修复：
		// 此前提前 return，每 30s 一个 ping 永久绕过 stall 判定）
		return w.stallCheck()
	case "node_start":
		w.progress = time.Now()
		// SSE 会回放本轮历史事件：基线里已经 success 的节点，其回放事件必须丢弃，
		// 否则 271 个已完成节点会全部重刷一遍（2026-12-08 实测刷屏）
		if w.baseStatus[nodeID] == "success" {
			return false, nil
		}
		w.running[nodeID] = true
		if !w.quiet {
			w.out("▶️  %-22s 开始", w.nodeName(nodeID))
		}
		w.emitJSON("node_start", w.nodeName(nodeID), "running", "")
	case "node_complete":
		w.progress = time.Now()
		if w.baseStatus[nodeID] == "success" && status == "success" {
			delete(w.running, nodeID)
			return false, nil // 回放的历史成功事件，已在上轮统计过
		}
		delete(w.running, nodeID)
		dur := ""
		if d, ok := data["duration_ms"].(float64); ok && d > 0 {
			dur = fmt.Sprintf(" (%.1fs)", d/1000)
		}
		if status == "failed" {
			errText, _ := data["error"].(string)
			if errText == "" {
				errText = "（无错误摘要，见 execution logs --node " + w.nodeName(nodeID) + "）"
			}
			w.failedNodes[nodeID] = errText
			w.out("🔴 %-22s 失败%s：%s", w.nodeName(nodeID), dur, firstLine(errText))
			w.emitJSON("node_failed", w.nodeName(nodeID), "failed", firstLine(errText))
		} else {
			if !w.quiet {
				w.out("✅ %-22s 成功%s", w.nodeName(nodeID), dur)
			}
			w.emitJSON("node_complete", w.nodeName(nodeID), status, "")
		}
	case "execution.log":
		w.progress = time.Now() // 日志也是进展信号（长任务采样期只发进度日志）
		// 游标：断线重连时只补缺口
		if lid, ok := data["id"].(float64); ok && int64(lid) > w.lastLogID {
			w.lastLogID = int64(lid)
		}
		lvl, _ := data["level"].(string)
		lnode, _ := data["node_name"].(string)
		if lnode == "" {
			lnode, _ = data["node_id"].(string)
			lnode = w.nodeName(lnode)
		}
		if lvl == "warn" || lvl == "error" || lvl == "fatal" {
			icon := "⚠️ "
			if lvl != "warn" {
				icon = "🔴"
			}
			w.out("%s [%s] %s %s", icon, lvl, lnode, firstLine(msg))
		} else if w.allLogs {
			w.out("   [%s] %s %s", lvl, lnode, firstLine(msg))
		}
		w.emitJSON("log", lnode, lvl, msg)
	case "execution_start", "execution_resumed":
		w.progress = time.Now()
		w.out("🚀 执行 %d 开始运行", w.id)
		w.emitJSON(typ, "", "running", "")
	case "execution_completed":
		w.progress = time.Now()
		dur := ""
		if d, ok := data["duration_ms"].(float64); ok && d > 0 {
			dur = fmt.Sprintf("（%.1fs）", d/1000)
		}
		if status == "failed" {
			errText, _ := data["error"].(string)
			// 汇总失败节点：优先用已收集的 node_complete(failed)
			if len(w.failedNodes) > 0 {
				names := make([]string, 0, len(w.failedNodes))
				for nid, m := range w.failedNodes {
					names = append(names, fmt.Sprintf("%s(%s)", w.nodeName(nid), firstLine(m)))
				}
				w.out("🏁 执行 %d 失败%s，失败节点：%s", w.id, dur, strings.Join(names, " | "))
			} else {
				w.out("🏁 执行 %d 失败%s：%s", w.id, dur, firstLine(errText))
			}
			w.emitJSON("execution_completed", "", "failed", firstLine(errText))
			return true, &ExitCodeError{Code: watchExitFailed, Msg: "execution failed"}
		}
		w.out("🏁 执行 %d 成功%s", w.id, dur)
		w.emitJSON("execution_completed", "", status, "")
		return true, nil
	}

	return w.stallCheck()
}

// stallCheck 停滞判定：只把「完全没有任何真实事件（ping 不算进展）」当卡死。
// 首次越界只告警，连续 2 个窗口无事件才退出（长采样/大模型加载期日志稀疏）。
// ping/keep-alive 事件也必须走到这里——否则每 30s 一个 ping 会永久绕过停滞判定
// （2026-12-10 修复：此前 ping case 提前 return，stall 形同虚设）。
func (w *execWatcher) stallCheck() (bool, error) {
	if w.stallTimeout > 0 && time.Since(w.progress) > w.stallTimeout {
		if w.stallWarned {
			w.out("🔴 连续 %s 无任何真实事件与日志 → 判定卡死（运行中节点：%s）",
				(2 * w.stallTimeout).Round(time.Second), w.runningList())
			return true, &ExitCodeError{Code: watchExitStalled, Msg: "no progress within stall-timeout"}
		}
		w.stallWarned = true
		w.out("🟠 已有 %s 无真实事件（运行中节点：%s）→ 继续观察，下个窗口仍无则判卡死",
			w.stallTimeout.Round(time.Second), w.runningList())
		w.progress = time.Now() // 进入第二个观察窗口
	}
	return false, nil
}

func (w *execWatcher) runningList() string {
	if len(w.running) == 0 {
		return "无"
	}
	names := make([]string, 0, len(w.running))
	for nid := range w.running {
		names = append(names, w.nodeName(nid))
	}
	return strings.Join(names, ", ")
}

// watchStderr 便于测试替换
var watchStderr io.Writer = os.Stderr
