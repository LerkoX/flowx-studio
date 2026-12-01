package service

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
)

// 执行列表列裁剪：metadata_json / runtime_yaml 是体积最大的两列（整跑节点输出与
// 整份执行快照），列表接口不得返回——列表与画布开局只用 id/status/时间/时长。
func TestListExecutionsOmitsHeavyColumns(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	database, err := db.New(dbPath)
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	defer database.Close()

	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config) VALUES (1, 'wf', 'Name: wf')`); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	// 模拟几十 MB 语义：内容长度足够大到「若被返回就能看出来」
	hugeMeta := `{"status":"success","metadata":{"NodeA.text":"` + strings.Repeat("x", 200<<10) + `"}}`
	for i := 0; i < 3; i++ {
		if _, err := database.Exec(
			`INSERT INTO executions (workflow_id, status, metadata_json, runtime_yaml) VALUES (1, 'success', ?, 'Name: snapshot')`,
			hugeMeta); err != nil {
			t.Fatalf("seed execution: %v", err)
		}
	}

	svc := &WorkflowService{db: database}
	resp, err := svc.ListExecutions(1, "", 1, 20)
	if err != nil {
		t.Fatalf("ListExecutions: %v", err)
	}
	items, ok := resp.Items.([]model.Execution)
	if !ok {
		t.Fatalf("items type = %T, want []model.Execution", resp.Items)
	}
	if len(items) != 3 {
		t.Fatalf("len(items) = %d, want 3", len(items))
	}
	if resp.Total != 3 {
		t.Fatalf("total = %d, want 3", resp.Total)
	}
	for _, item := range items {
		if item.MetadataJSON != nil {
			t.Fatalf("execution %d 列表项不应带 metadata（%d 字节）", item.ID, len(*item.MetadataJSON))
		}
		if item.RuntimeYAML != nil {
			t.Fatalf("execution %d 列表项不应带 runtime_yaml", item.ID)
		}
		// 列表需要的字段必须齐全（裁剪不能把展示字段也裁掉）
		if item.Status != "success" || item.WorkflowID != 1 || item.Trigger != "manual" {
			t.Fatalf("execution %d 列表字段异常: %+v", item.ID, item)
		}
		if item.CreatedAt.IsZero() {
			t.Fatalf("execution %d 缺少 created_at", item.ID)
		}
	}
}

// 列表裁剪后详情接口仍必须返回 metadata（画布回放靠它播种节点输出）。
func TestGetExecutionKeepsMetadata(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	database, err := db.New(dbPath)
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	defer database.Close()

	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config) VALUES (1, 'wf', 'Name: wf')`); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	meta := `{"status":"success","metadata":{"NodeA.text":"hello"}}`
	res, err := database.Exec(`INSERT INTO executions (workflow_id, status, metadata_json) VALUES (1, 'success', ?)`, meta)
	if err != nil {
		t.Fatalf("seed execution: %v", err)
	}
	execID, _ := res.LastInsertId()

	svc := &WorkflowService{db: database}
	exec, err := svc.GetExecution(execID)
	if err != nil {
		t.Fatalf("GetExecution: %v", err)
	}
	if exec.MetadataJSON == nil || *exec.MetadataJSON != meta {
		t.Fatalf("详情接口 metadata 丢失: %+v", exec.MetadataJSON)
	}
}

// 执行终态时回收内存日志环形缓冲区（此前 Remove 无调用点，每个执行最多
// 1000 条日志对象常驻到进程重启）。
func TestExecutionCompleteDropsLogRingBuffer(t *testing.T) {
	svc := newCancelTestService(t, 201, "")
	svc.logRing.Append(201, map[string]interface{}{"message": "hello"})
	svc.logRing.Append(201, map[string]interface{}{"message": "world"})
	if got := len(svc.RecentExecutionLogs(201)); got != 2 {
		t.Fatalf("seed ring buffer entries = %d, want 2", got)
	}

	svc.persistRuntimeEvent(runtime.ExecutionEvent{
		Type: "execution_complete", ExecutionID: 201, Status: "SUCCESS",
	})

	if got := svc.RecentExecutionLogs(201); len(got) != 0 {
		t.Fatalf("执行结束后环形缓冲区应被清空，仍有 %d 条", len(got))
	}
}

// 环形缓冲区自身的边界：Remove 幂等、Remove 后 Append 可重新建缓冲。
func TestLogRingBufferRemove(t *testing.T) {
	ring := NewLogRingBuffer(4)
	ring.Append(1, map[string]interface{}{"n": 1})
	ring.Remove(1)
	ring.Remove(1) // 幂等：不存在时不 panic
	if got := ring.Recent(1); len(got) != 0 {
		t.Fatalf("Remove 后应为空，got %d", len(got))
	}

	ring.Append(1, map[string]interface{}{"n": 2})
	if got := ring.Recent(1); len(got) != 1 {
		t.Fatalf("Remove 后可重新追加，got %d", len(got))
	}

	// 容量上界仍然成立
	for i := 0; i < 10; i++ {
		ring.Append(1, map[string]interface{}{"n": i})
	}
	if got := len(ring.Recent(1)); got != 4 {
		t.Fatalf("容量上界失效，got %d, want 4", got)
	}

	// nil 接收者是合法的「未启用」状态（部分只装配 DB 的测试/服务会不建缓冲区）
	var nilRing *LogRingBuffer
	nilRing.Remove(1)
	if got := nilRing.Recent(1); got != nil {
		t.Fatalf("nil ring Recent 应返回 nil, got %v", got)
	}
}
