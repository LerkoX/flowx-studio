package service

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
)

// P-C2 回归（服务层）：顶层 nodeRef / 缺 config.nodeRef 的 YAML 必须在
// create / update / 执行展开三处都报明确错误，不允许静默跳过后节点空跑 success。

const topLevelNodeRefYAML = `Name: toplevel-ref
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    nodeRef: echo@1.1.0
`

// workflow create：缺 config.nodeRef 报错（含节点 id 与期望写法）
func TestWorkflowCreate_RejectsTopLevelNodeRef(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer database.Close()
	svc := NewWorkflowService(database, runtime.NewAdapter(), event.NewBus(), nil)

	_, err = svc.Create(&model.Workflow{Name: "wf", YAMLConfig: topLevelNodeRefYAML, Status: "draft"})
	if err == nil {
		t.Fatal("Create() expected error for top-level nodeRef, got nil")
	}
	for _, want := range []string{"'A'", "missing config.nodeRef", "nodeRef 必须写在 config 下", "echo@1.1.0"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should contain %q", err.Error(), want)
		}
	}
}

// workflow update：同样报错，且 DB 内容不被改写
func TestWorkflowUpdate_RejectsTopLevelNodeRef(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer database.Close()
	svc := NewWorkflowService(database, runtime.NewAdapter(), event.NewBus(), nil)

	good := "Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    config:\n      nodeRef: echo\n"
	wf, err := svc.Create(&model.Workflow{Name: "wf", YAMLConfig: good, Status: "draft"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	err = svc.Update(wf.ID, &model.Workflow{Name: "wf", YAMLConfig: topLevelNodeRefYAML, Status: "draft"})
	if err == nil || !strings.Contains(err.Error(), "'A'") || !strings.Contains(err.Error(), "missing config.nodeRef") {
		t.Fatalf("Update() error = %v, want missing config.nodeRef error naming node A", err)
	}

	cur, err := svc.Get(wf.ID)
	if err != nil {
		t.Fatalf("get after failed update: %v", err)
	}
	if cur.YAMLConfig != good {
		t.Fatal("failed update must not rewrite stored yaml")
	}
}

// MockRun（执行前展开的同步入口）：缺 config.nodeRef 在展开处报错。
// 直插 DB 模拟存量脏数据（绕过 create 校验），验证展开器这道闸。
func TestMockRun_RejectsTopLevelNodeRef(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer database.Close()
	bus := event.NewBus()
	nodeSvc := NewNodeService(database, bus)
	svc := NewWorkflowService(database, runtime.NewAdapter(), bus, nodeSvc)

	if _, err := database.Exec("INSERT INTO workflows (id, name, description, intent, yaml_config) VALUES (1, 'legacy', '', '', ?)", topLevelNodeRefYAML); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	_, err = svc.MockRun(1)
	if err == nil {
		t.Fatal("MockRun() expected error for top-level nodeRef, got nil")
	}
	// MockRun 先过校验闸（校验与展开器检查口径一致），错误来源任一闸均可，
	// 但必须含节点 id、缺失字段说明与迁移指引
	for _, want := range []string{"'A'", "missing config.nodeRef", "echo@1.1.0"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should contain %q", err.Error(), want)
		}
	}
}

// 执行前：Run 对存量脏数据（校验上线前写入 DB 的顶层 nodeRef 工作流）同步拒绝；
// 而 runWorkflow 内的展开闸（第三道闸，防御纵深）对绕过校验直达的 YAML 同样拦截：
// 执行置 failed 并落明确 error_message，而不是空跑 102 节点 525ms 假成功。
func TestRun_LegacyTopLevelNodeRefFailsFast(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer database.Close()
	bus := event.NewBus()
	nodeSvc := NewNodeService(database, bus)
	rt := runtime.NewAdapter()
	defer rt.Stop()
	svc := NewWorkflowService(database, rt, bus, nodeSvc)

	// 直插 DB 模拟存量数据
	if _, err := database.Exec("INSERT INTO workflows (id, name, description, intent, yaml_config) VALUES (1, 'legacy', '', '', ?)", topLevelNodeRefYAML); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}

	// ① Run 入口：执行前校验同步拒绝，不创建执行记录
	if _, _, err := svc.Run(1, nil, false); err == nil || !strings.Contains(err.Error(), "'A'") || !strings.Contains(err.Error(), "missing config.nodeRef") {
		t.Fatalf("Run() error = %v, want sync validation error naming node A", err)
	}

	// ② runWorkflow 展开闸：绕过校验直达（防御纵深）也能拦住
	wf, err := svc.Get(1)
	if err != nil {
		t.Fatalf("get workflow: %v", err)
	}
	res, err := database.Exec("INSERT INTO executions (workflow_id, status, trigger, started_at) VALUES (1, 'running', 'manual', ?)", time.Now())
	if err != nil {
		t.Fatalf("seed execution: %v", err)
	}
	execID, _ := res.LastInsertId()
	svc.runWorkflow(execID, wf)

	exec, err := svc.GetExecution(execID)
	if err != nil {
		t.Fatalf("get execution: %v", err)
	}
	if exec.Status != "failed" {
		t.Fatalf("execution status = %s, want failed", exec.Status)
	}
	errMsg := ""
	if exec.ErrorMessage != nil {
		errMsg = *exec.ErrorMessage
	}
	for _, want := range []string{`node "A"`, "missing config.nodeRef", "echo@1.1.0"} {
		if !strings.Contains(errMsg, want) {
			t.Fatalf("execution error_message = %q, should contain %q", errMsg, want)
		}
	}
}
