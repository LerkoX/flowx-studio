package service

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/runtime"
)

// 节点失败原因链路测试（ux B-2 / 浏览器 E2E FAIL 修复）：
// 失败事件 → execution_nodes.error 落库 → executions.error_message / error_node_id 汇总。
//
// 事故：executions.error_message、execution_nodes.error 全链路没有数据源写入，
// error_node_id 全仓只读不写；前端已实现「有 error 就展示」，但后端从不写，
// UI 只能显示节点名，拿不到 "command exited with code 1" 这类文本。

// newErrorTestService 构造带事件总线的 WorkflowService（不启动事件桥，
// 便于直接调用 persistRuntimeEvent 做单步断言）。
func newErrorTestService(t *testing.T) *WorkflowService {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	if _, err := database.Exec("INSERT INTO workflows (id, name, yaml_config) VALUES (1, 't', 'Name: t')"); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}

	return &WorkflowService{
		db:          database,
		eventBus:    event.NewBus(),
		logRing:     NewLogRingBuffer(100),
		metaCache:   make(map[int64]map[string]interface{}),
		previewSrcs: make(map[string]*previewSource),
	}
}

// seedErrorExec 种一条执行 + 可选节点行（status/error 可空）
func seedErrorExec(t *testing.T, svc *WorkflowService, execID int64, nodes ...[3]string) {
	t.Helper()
	if _, err := svc.db.Exec("INSERT INTO executions (id, workflow_id, status) VALUES (?, 1, 'running')", execID); err != nil {
		t.Fatalf("seed execution: %v", err)
	}
	for _, n := range nodes { // [nodeID, status, error]
		var nodeErr interface{}
		if n[2] != "" {
			nodeErr = n[2]
		}
		if _, err := svc.db.Exec(
			`INSERT INTO execution_nodes (execution_id, node_id, node_name, status, error) VALUES (?, ?, ?, ?, ?)`,
			execID, n[0], n[0], n[1], nodeErr); err != nil {
			t.Fatalf("seed node %s: %v", n[0], err)
		}
	}
}

// captureEvents 收集事件总线上的事件（类型 + data）
func captureEvents(t *testing.T, svc *WorkflowService) (*[]event.Event, func()) {
	t.Helper()
	ch, unsub := svc.eventBus.Subscribe()
	collected := &[]event.Event{}
	done := make(chan struct{})
	go func() {
		for {
			select {
			case evt, ok := <-ch:
				if !ok {
					close(done)
					return
				}
				*collected = append(*collected, evt)
			case <-time.After(200 * time.Millisecond):
				close(done)
				return
			}
		}
	}()
	return collected, func() {
		unsub()
		<-done
	}
}

// TestPersistNodeComplete_PersistsErrorText 失败事件携带的 error 必须落到
// execution_nodes.error，且随 node_complete 事件下发（SSE 侧同源）。
func TestPersistNodeComplete_PersistsErrorText(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 100, [3]string{"Gen", "running", ""})

	events, drain := captureEvents(t, svc)
	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "node_complete",
		ExecutionID: 100,
		NodeID:      "Gen",
		Status:      "failed",
		Timestamp:   time.Now(),
		Data:        map[string]interface{}{"error": "step run failed: command exited with code 1"},
	})
	drain()

	var node struct {
		Status string  `db:"status"`
		Error  *string `db:"error"`
	}
	if err := svc.db.Get(&node, `SELECT status, error FROM execution_nodes WHERE execution_id = 100 AND node_id = 'Gen'`); err != nil {
		t.Fatalf("read node: %v", err)
	}
	if node.Status != "failed" {
		t.Errorf("node status = %q, want failed", node.Status)
	}
	if node.Error == nil || *node.Error != "step run failed: command exited with code 1" {
		t.Fatalf("node error = %v, want the event error text", node.Error)
	}

	// SSE：node_complete 事件 data 里必须带 error（前端/CLI 从同一事件消费）
	var sawErr bool
	for _, evt := range *events {
		if evt.Type != "node_complete" {
			continue
		}
		data, _ := evt.Data.(map[string]interface{})
		if msg, _ := data["error"].(string); strings.Contains(msg, "exited with code 1") {
			sawErr = true
		}
	}
	if !sawErr {
		t.Errorf("node_complete event missing error text: %+v", *events)
	}
}

// TestPersistNodeComplete_FallsBackToErrorLog 事件里没有错误文本（旧 adapter /
// 直连事件）时，回退到该节点最后一条 error 级日志——dag 在节点失败后必定推一条。
func TestPersistNodeComplete_FallsBackToErrorLog(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 101, [3]string{"Boom", "running", ""})
	if _, err := svc.db.Exec(
		`INSERT INTO execution_logs (execution_id, node_id, node_name, level, message, timestamp) VALUES (101, 'Boom', 'Boom', 'error', 'command exited with code 7', ?)`,
		time.Now()); err != nil {
		t.Fatalf("seed log: %v", err)
	}

	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "node_complete",
		ExecutionID: 101,
		NodeID:      "Boom",
		Status:      "failed",
		Timestamp:   time.Now(),
	})

	var nodeErr *string
	if err := svc.db.Get(&nodeErr, `SELECT error FROM execution_nodes WHERE execution_id = 101 AND node_id = 'Boom'`); err != nil {
		t.Fatalf("read node: %v", err)
	}
	if nodeErr == nil || *nodeErr != "command exited with code 7" {
		t.Fatalf("node error = %v, want log fallback text", nodeErr)
	}
}

// TestPersistNodeComplete_SuccessKeepsNoError 成功路径不得写入错误，
// 且续跑成功后必须清掉上一轮失败残留的 error（节点行不能绿着带红文案）。
func TestPersistNodeComplete_SuccessKeepsNoError(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 102, [3]string{"Retry", "running", "stale error from previous attempt"})

	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "node_complete",
		ExecutionID: 102,
		NodeID:      "Retry",
		Status:      "success",
		Timestamp:   time.Now(),
		Data:        map[string]interface{}{"outputs": map[string]interface{}{"x": "1"}},
	})

	var node struct {
		Status string  `db:"status"`
		Error  *string `db:"error"`
	}
	if err := svc.db.Get(&node, `SELECT status, error FROM execution_nodes WHERE execution_id = 102 AND node_id = 'Retry'`); err != nil {
		t.Fatalf("read node: %v", err)
	}
	if node.Status != "success" || node.Error != nil {
		t.Errorf("status/error = %q/%v, want success/nil", node.Status, node.Error)
	}
}

// TestPersistNodeComplete_TruncatesLongError 超长错误摘要按 2000 字符截断
// （executor 偶发把整段输出当错误回传，不能把 DB 行写成数十 KB）。
func TestPersistNodeComplete_TruncatesLongError(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 103, [3]string{"Verbose", "running", ""})

	huge := strings.Repeat("x", 5000)
	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "node_complete",
		ExecutionID: 103,
		NodeID:      "Verbose",
		Status:      "failed",
		Timestamp:   time.Now(),
		Data:        map[string]interface{}{"error": huge},
	})

	var nodeErr *string
	if err := svc.db.Get(&nodeErr, `SELECT error FROM execution_nodes WHERE execution_id = 103 AND node_id = 'Verbose'`); err != nil {
		t.Fatalf("read node: %v", err)
	}
	if nodeErr == nil {
		t.Fatal("node error is nil, want truncated text")
	}
	if len([]rune(*nodeErr)) != maxErrorMessageLen {
		t.Errorf("error length = %d runes, want %d", len([]rune(*nodeErr)), maxErrorMessageLen)
	}
}

// TestPersistExecutionComplete_WritesErrorSummary 执行终态 failed 时必须写入
// executions.error_message 与 error_node_id（首个失败节点），并随事件下发。
func TestPersistExecutionComplete_WritesErrorSummary(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 104,
		[3]string{"A", "success", ""},
		[3]string{"B", "failed", "step run failed: command exited with code 1"},
		[3]string{"C", "failed", "downstream skipped"},
	)

	events, drain := captureEvents(t, svc)
	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "execution_complete",
		ExecutionID: 104,
		Status:      "FAILED",
		Timestamp:   time.Now(),
	})
	drain()

	var exec struct {
		Status       string  `db:"status"`
		ErrorMessage *string `db:"error_message"`
		ErrorNodeID  *string `db:"error_node_id"`
	}
	if err := svc.db.Get(&exec, `SELECT status, error_message, error_node_id FROM executions WHERE id = 104`); err != nil {
		t.Fatalf("read execution: %v", err)
	}
	if exec.Status != "failed" {
		t.Errorf("status = %q, want failed", exec.Status)
	}
	if exec.ErrorMessage == nil || *exec.ErrorMessage != "step run failed: command exited with code 1" {
		t.Errorf("error_message = %v, want first failed node error", exec.ErrorMessage)
	}
	if exec.ErrorNodeID == nil || *exec.ErrorNodeID != "B" {
		t.Errorf("error_node_id = %v, want B", exec.ErrorNodeID)
	}

	var sawNodeID bool
	for _, evt := range *events {
		if evt.Type != "execution_complete" {
			continue
		}
		data, _ := evt.Data.(map[string]interface{})
		if id, _ := data["error_node_id"].(string); id == "B" {
			if msg, _ := data["error"].(string); strings.Contains(msg, "exited with code 1") {
				sawNodeID = true
			}
		}
	}
	if !sawNodeID {
		t.Errorf("execution_complete event missing error/error_node_id: %+v", *events)
	}
}

// TestPersistExecutionComplete_SuccessAndCancelledClearError 成功/取消路径
// 不得写入错误：旧值必须被清空，且不得带入 error_node_id。
func TestPersistExecutionComplete_SuccessAndCancelledClearError(t *testing.T) {
	svc := newErrorTestService(t)
	seedErrorExec(t, svc, 105, [3]string{"A", "success", ""})
	if _, err := svc.db.Exec(`UPDATE executions SET error_message = 'stale', error_node_id = 'A' WHERE id = 105`); err != nil {
		t.Fatalf("seed stale error: %v", err)
	}
	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "execution_complete",
		ExecutionID: 105,
		Status:      "SUCCESS",
		Timestamp:   time.Now(),
	})
	var exec struct {
		ErrorMessage *string `db:"error_message"`
		ErrorNodeID  *string `db:"error_node_id"`
	}
	if err := svc.db.Get(&exec, `SELECT error_message, error_node_id FROM executions WHERE id = 105`); err != nil {
		t.Fatalf("read execution: %v", err)
	}
	if exec.ErrorMessage != nil || exec.ErrorNodeID != nil {
		t.Errorf("success path wrote error: message=%v node=%v", exec.ErrorMessage, exec.ErrorNodeID)
	}

	// 用户显式取消：引擎随后可能报 FAILED（节点被 SIGTERM），终态尊重 cancelled，且不写错误
	seedErrorExec(t, svc, 106, [3]string{"B", "failed", "killed by signal"})
	if _, err := svc.db.Exec(`UPDATE executions SET status = 'cancelled' WHERE id = 106`); err != nil {
		t.Fatalf("mark cancelled: %v", err)
	}
	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type:        "execution_complete",
		ExecutionID: 106,
		Status:      "FAILED",
		Timestamp:   time.Now(),
	})
	var cancelled struct {
		Status       string  `db:"status"`
		ErrorMessage *string `db:"error_message"`
		ErrorNodeID  *string `db:"error_node_id"`
	}
	if err := svc.db.Get(&cancelled, `SELECT status, error_message, error_node_id FROM executions WHERE id = 106`); err != nil {
		t.Fatalf("read execution: %v", err)
	}
	if cancelled.Status != "cancelled" {
		t.Errorf("status = %q, want cancelled", cancelled.Status)
	}
	if cancelled.ErrorMessage != nil || cancelled.ErrorNodeID != nil {
		t.Errorf("cancelled path wrote error: message=%v node=%v", cancelled.ErrorMessage, cancelled.ErrorNodeID)
	}
}

// TestRun_FailedWorkflowEndToEndErrorChain 全链路（真引擎 + 本地执行器 + 事件桥）：
// 节点命令非零退出 → execution_nodes.error 有文本 → executions.error_message /
// error_node_id 有值，且详情接口（GetExecution）能读到。
func TestRun_FailedWorkflowEndToEndErrorChain(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	defer database.Close()

	yamlConfig := `Name: fail-chain
Graph: |
  stateDiagram-v2
  [*] --> Ok
  Ok --> Boom
  Boom --> [*]
Nodes:
  Ok:
    executor: local-shell
    steps:
      - name: run
        run: echo ok
  Boom:
    executor: local-shell
    steps:
      - name: run
        run: exit 5
Executors:
  local-shell:
    type: local
    config:
      shell: bash
`
	if _, err := database.Exec("INSERT INTO workflows (id, name, description, intent, yaml_config) VALUES (1, 't', '', '', ?)", yamlConfig); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}

	rt := runtime.NewAdapter()
	defer rt.Stop()
	svc := NewWorkflowService(database, rt, event.NewBus(), nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	svc.StartEventBridge(ctx)

	execID, _, err := svc.Run(1, nil, false)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	// 等待执行终结（引擎失败路径通常 1~2 秒，给足 30 秒）
	deadline := time.Now().Add(30 * time.Second)
	var status string
	for time.Now().Before(deadline) {
		if err := database.Get(&status, "SELECT status FROM executions WHERE id = ?", execID); err == nil {
			if status == "failed" || status == "success" || status == "cancelled" {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if status != "failed" {
		t.Fatalf("execution status = %q, want failed", status)
	}

	// 节点行内错误（前端节点 tab / 卡片摘要 / 日志定位的数据源）
	var boom struct {
		Status string  `db:"status"`
		Error  *string `db:"error"`
	}
	if err := database.Get(&boom, `SELECT status, error FROM execution_nodes WHERE execution_id = ? AND node_id = 'Boom'`, execID); err != nil {
		t.Fatalf("read Boom node: %v", err)
	}
	if boom.Status != "failed" {
		t.Errorf("Boom status = %q, want failed", boom.Status)
	}
	if boom.Error == nil || !strings.Contains(*boom.Error, "exited with code 5") {
		t.Fatalf("Boom error = %v, want containing 'exited with code 5'", boom.Error)
	}

	// 成功节点不得带错误
	var okErr *string
	if err := database.Get(&okErr, `SELECT error FROM execution_nodes WHERE execution_id = ? AND node_id = 'Ok'`, execID); err != nil {
		t.Fatalf("read Ok node: %v", err)
	}
	if okErr != nil {
		t.Errorf("Ok node error = %v, want nil", okErr)
	}

	// 执行级汇总 + 详情接口
	exec, err := svc.GetExecution(execID)
	if err != nil {
		t.Fatalf("GetExecution: %v", err)
	}
	if exec.ErrorNodeID == nil || *exec.ErrorNodeID != "Boom" {
		t.Errorf("execution.error_node_id = %v, want Boom", exec.ErrorNodeID)
	}
	if exec.ErrorMessage == nil || !strings.Contains(*exec.ErrorMessage, "exited with code 5") {
		t.Fatalf("execution.error_message = %v, want containing 'exited with code 5'", exec.ErrorMessage)
	}
}
