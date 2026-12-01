package runtime

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/LerkoX/flowx/core"
	"github.com/LerkoX/flowx/logger"
)

// fakeNode 只实现失败原因提炼所需的 dag.Node 子集（运行时状态）。
type fakeNode struct {
	id string
	rs *core.NodeRuntimeStatus
}

func (n *fakeNode) Id() string                                      { return n.id }
func (n *fakeNode) WorkflowId() string                              { return "" }
func (n *fakeNode) Status() string                                  { return "" }
func (n *fakeNode) Get(key string) string                           { return "" }
func (n *fakeNode) Set(key string, value any)                       {}
func (n *fakeNode) GetExecutor() string                             { return "" }
func (n *fakeNode) GetSteps() []core.Step                           { return nil }
func (n *fakeNode) GetConfig() map[string]any                       { return nil }
func (n *fakeNode) GetRuntimeStatus() *core.NodeRuntimeStatus       { return n.rs }
func (n *fakeNode) SetRuntimeStatus(status *core.NodeRuntimeStatus) { n.rs = status }
func (n *fakeNode) GetStepRuntimeStatus(stepName string) *core.StepRuntimeStatus {
	return nil
}
func (n *fakeNode) SetStepRuntimeStatus(stepStatus *core.StepRuntimeStatus) {}
func (n *fakeNode) EnsureIds()                                              {}

// TestNodeFailureSummary 失败原因提炼：步骤级错误优先（与 dag 的错误日志文案一致），
// 无步骤错误时返回空串由调用方回退日志暂存。
func TestNodeFailureSummary(t *testing.T) {
	if got := nodeFailureSummary(nil); got != "" {
		t.Errorf("nil node summary = %q, want empty", got)
	}

	// 无运行时状态（executor 准备失败等）
	if got := nodeFailureSummary(&fakeNode{id: "A"}); got != "" {
		t.Errorf("no runtime status summary = %q, want empty", got)
	}

	// 单步骤失败：带步骤名（对齐 dag pushErrorLog 的 "step <name> failed: <err>"）
	node := &fakeNode{id: "A", rs: &core.NodeRuntimeStatus{Steps: []core.StepRuntimeStatus{
		{Name: "first", Status: core.StatusSuccess},
		{Name: "run", Status: core.StatusFailed, Error: "command exited with code 1"},
	}}}
	if got, want := nodeFailureSummary(node), "step run failed: command exited with code 1"; got != want {
		t.Errorf("summary = %q, want %q", got, want)
	}

	// 多步骤失败：取最后一个失败步骤
	node.rs.Steps = append(node.rs.Steps, core.StepRuntimeStatus{
		Name: "post", Status: core.StatusFailed, Error: "boom",
	})
	if got, want := nodeFailureSummary(node), "step post failed: boom"; got != want {
		t.Errorf("summary = %q, want %q", got, want)
	}

	// 步骤状态是 FAILED 但没有错误文本 → 不产生摘要
	node.rs.Steps = []core.StepRuntimeStatus{{Name: "run", Status: core.StatusFailed}}
	if got := nodeFailureSummary(node); got != "" {
		t.Errorf("empty step error summary = %q, want empty", got)
	}
}

// TestAdapterErrorLogCapture 错误日志暂存：只收 error 级且带节点 ID 的日志，
// 取出即消费，可单条/整条执行清理。
func TestAdapterErrorLogCapture(t *testing.T) {
	a := NewAdapter()
	defer a.Stop()

	// 非 error / 无节点 ID 的日志不入账
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "raw-wf", Node: "A", Level: logger.LevelInfo, Message: "info line"})
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "raw-wf", Level: logger.LevelError, Message: "no node"})
	if got := a.takeNodeError(1, "A"); got != "" {
		t.Errorf("takeNodeError = %q, want empty (info level ignored)", got)
	}

	// 未注册映射的 workflow ID 原样作 key（真实链路里由 RegisterWorkflow 归一到 exec-<id>）
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "raw-wf", Node: "A", Level: logger.LevelError, Message: "not addressable by exec id"})
	if got := a.takeNodeError(1, "A"); got != "" {
		t.Errorf("takeNodeError = %q, want empty (workflow id not mapped)", got)
	}

	// 用真实键路径验证：RegisterWorkflow 后 entry.Workflow 被归一化为 exec-<id>
	a.logPusher.RegisterWorkflow("exec-9", 9)
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "exec-9", Node: "Boom", Level: logger.LevelError, Message: "step run failed: command exited with code 1"})
	if got, want := a.takeNodeError(9, "Boom"), "step run failed: command exited with code 1"; got != want {
		t.Fatalf("takeNodeError = %q, want %q", got, want)
	}
	// 取出即消费
	if got := a.takeNodeError(9, "Boom"); got != "" {
		t.Errorf("second take should be empty, got %q", got)
	}

	// forgetNodeError 单节点清理
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "exec-9", Node: "C", Level: logger.LevelError, Message: "c failed"})
	a.forgetNodeError(9, "C")
	if got := a.takeNodeError(9, "C"); got != "" {
		t.Errorf("forgetNodeError did not clear, got %q", got)
	}

	// forgetExecutionErrors 整条执行清理，且不影响其他执行
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "exec-9", Node: "D", Level: logger.LevelError, Message: "d failed"})
	a.logPusher.RegisterWorkflow("exec-10", 10)
	a.logPusher.Push(context.Background(), logger.Entry{Workflow: "exec-10", Node: "D", Level: logger.LevelError, Message: "other exec"})
	a.forgetExecutionErrors(9)
	if got := a.takeNodeError(9, "D"); got != "" {
		t.Errorf("forgetExecutionErrors left %q", got)
	}
	if got, want := a.takeNodeError(10, "D"), "other exec"; got != want {
		t.Errorf("other execution error = %q, want %q", got, want)
	}
}

// TestExecuteWorkflow_FailedNodeEventCarriesError 端到端（真引擎 + 本地执行器）：
// 节点命令以非零码退出时，node_complete 事件必须携带错误摘要——
// 这是 execution_nodes.error / executions.error_message 的唯一文本来源，
// 修复前事件里只有 status=failed，UI 只能显示节点名而看不到原因。
func TestExecuteWorkflow_FailedNodeEventCarriesError(t *testing.T) {
	a := NewAdapter()
	defer a.Stop()
	a.SetExportHandler(func(int64, string) {})

	yamlConfig := `Version: "1.0"
Name: fail-node-error
Executors:
  local-shell:
    type: local
    config:
      shell: bash
Graph: |
  stateDiagram-v2
  [*] --> Boom
  Boom --> [*]
Nodes:
  Boom:
    executor: local-shell
    steps:
      - name: run
        run: exit 3
`
	if err := a.ExecuteWorkflow(context.Background(), 7, yamlConfig); err != nil {
		t.Fatalf("ExecuteWorkflow: %v", err)
	}

	timeout := time.After(30 * time.Second)
	for {
		select {
		case evt := <-a.GetEvents():
			if evt.Type == "node_complete" && evt.NodeID == "Boom" {
				if evt.Status != "failed" {
					t.Fatalf("node_complete status = %q, want failed", evt.Status)
				}
				msg, _ := evt.Data["error"].(string)
				if !strings.Contains(msg, "exited with code 3") {
					t.Fatalf("node_complete error = %q, want containing 'exited with code 3'", msg)
				}
				return
			}
			if evt.Type == "execution_complete" {
				t.Fatalf("execution finished before failed node_complete event (status=%q)", evt.Status)
			}
		case <-timeout:
			t.Fatal("timed out waiting for failed node_complete event")
		}
	}
}
