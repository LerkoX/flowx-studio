package service

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
)

// 日志游标分页（before_id / after_id）与 offset 向后兼容的回归测试。
//
// 背景：原先只能用 offset 翻页（offset = 已加载条数），而运行中的执行日志在
// 实时追加——「已加载条数」并不是稳定游标，翻页窗口会漂移（重复行/漏行）。
// 游标改为按自增主键 id：before_id 取更早一页，after_id 补断线缺口。

// newLogCursorTestService 构造只用于日志查询测试的服务，并预置一次执行
func newLogCursorTestService(t *testing.T) (*WorkflowService, int64) {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec("INSERT INTO workflows (id, name, yaml_config) VALUES (1, 't', 'Name: t')"); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	if _, err := database.Exec("INSERT INTO executions (id, workflow_id) VALUES (700, 1)"); err != nil {
		t.Fatalf("seed execution: %v", err)
	}
	svc := &WorkflowService{
		db:          database,
		eventBus:    event.NewBus(),
		logRing:     NewLogRingBuffer(1000),
		previewSrcs: make(map[string]*previewSource),
	}
	return svc, 700
}

// seedLogs 顺序写入 n 条日志，返回按写入顺序的 id 列表
func seedLogs(t *testing.T, svc *WorkflowService, execID int64, n int) []int64 {
	t.Helper()
	ids := make([]int64, 0, n)
	for i := 0; i < n; i++ {
		res, err := svc.db.Exec(`
			INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`, execID, "Node", "Node", "", "info", fmt.Sprintf("line-%d", i), "", time.Now())
		if err != nil {
			t.Fatalf("seed log %d: %v", i, err)
		}
		id, err := res.LastInsertId()
		if err != nil {
			t.Fatalf("last insert id: %v", err)
		}
		ids = append(ids, id)
	}
	return ids
}

func logMessages(t *testing.T, resp map[string]interface{}) []string {
	t.Helper()
	logs, ok := resp["items"].([]model.ExecutionLog)
	if !ok {
		t.Fatalf("items 类型不对: %T", resp["items"])
	}
	out := make([]string, 0, len(logs))
	for _, l := range logs {
		out = append(out, l.Message)
	}
	return out
}

// before_id：从尾部向更早翻页，页间无重复无遗漏（与实时追加无关）
func TestGetExecutionLogs_BeforeIDPaging(t *testing.T) {
	svc, execID := newLogCursorTestService(t)
	ids := seedLogs(t, svc, execID, 10)

	// 第一页：最后 4 条（desc）
	page1, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "desc", Limit: 4,
	})
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	got := logMessages(t, page1)
	want := []string{"line-9", "line-8", "line-7", "line-6"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("page1 = %v, want %v", got, want)
		}
	}
	if page1["has_more"] != true {
		t.Fatalf("page1 应还有更早的日志")
	}

	// 第二页：游标 = 本页最小 id 之上的一条（即 id < page1 最后一条）
	page2, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "desc", Limit: 4, BeforeID: ids[6],
	})
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	got2 := logMessages(t, page2)
	want2 := []string{"line-5", "line-4", "line-3", "line-2"}
	for i := range want2 {
		if got2[i] != want2[i] {
			t.Fatalf("page2 = %v, want %v", got2, want2)
		}
	}
	if page2["before_id"] != ids[6] {
		t.Fatalf("before_id 应原样回显，got %v", page2["before_id"])
	}

	// 第三页：只剩 1 条，且 has_more=false（不会再多查一轮空页）
	page3, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "desc", Limit: 4, BeforeID: ids[2],
	})
	if err != nil {
		t.Fatalf("page3: %v", err)
	}
	if got := logMessages(t, page3); len(got) != 2 || got[0] != "line-1" || got[1] != "line-0" {
		t.Fatalf("page3 = %v", got)
	}
	if page3["has_more"] != false {
		t.Fatalf("最后一页 has_more 应为 false")
	}
}

// before_id 在「实时追加」时依然稳定：游标是 id 而非「已加载条数」，
// 翻页期间插入新行不会造成重复行（offset 口径的经典缺陷）
func TestGetExecutionLogs_BeforeIDStableUnderAppend(t *testing.T) {
	svc, execID := newLogCursorTestService(t)
	ids := seedLogs(t, svc, execID, 6)

	page1, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "desc", Limit: 3,
	})
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	if got := logMessages(t, page1); got[0] != "line-5" {
		t.Fatalf("page1 = %v", got)
	}

	// 模拟运行中的执行：翻页期间又来了 5 条实时日志（落库）
	seedLogs(t, svc, execID, 5)

	// 用游标（id < ids[3]）取更早一页：仍是 line-2/1/0，不会重复 line-3..5
	page2, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "desc", Limit: 3, BeforeID: ids[3],
	})
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	got := logMessages(t, page2)
	want := []string{"line-2", "line-1", "line-0"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("page2 = %v, want %v", got, want)
		}
	}
	// total 统计的是过滤条件下的总数（含新追加的 5 条 = 11），不含游标
	if page2["total"] != 11 {
		t.Fatalf("total = %v, want 11", page2["total"])
	}
}

// after_id：断线重连后只补缺口（只返回比游标新的行）
func TestGetExecutionLogs_AfterIDGapFill(t *testing.T) {
	svc, execID := newLogCursorTestService(t)
	ids := seedLogs(t, svc, execID, 4)

	resp, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "asc", Limit: 100, AfterID: ids[1],
	})
	if err != nil {
		t.Fatalf("after_id: %v", err)
	}
	got := logMessages(t, resp)
	if len(got) != 2 || got[0] != "line-2" || got[1] != "line-3" {
		t.Fatalf("after_id 应只返回缺口, got %v", got)
	}
	if resp["after_id"] != ids[1] {
		t.Fatalf("after_id 应原样回显, got %v", resp["after_id"])
	}
	if resp["total"] != 4 {
		t.Fatalf("total 不受游标影响, got %v", resp["total"])
	}

	// 游标已是最新：返回空集且 has_more=false
	resp2, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "asc", Limit: 100, AfterID: ids[3],
	})
	if err != nil {
		t.Fatalf("after_id tail: %v", err)
	}
	if len(logMessages(t, resp2)) != 0 || resp2["has_more"] != false {
		t.Fatalf("游标为最新时应返回空, got %v", resp2)
	}
}

// 游标与过滤条件叠加：只补「匹配过滤条件」的缺口
func TestGetExecutionLogs_AfterIDWithFilter(t *testing.T) {
	svc, execID := newLogCursorTestService(t)
	ids := seedLogs(t, svc, execID, 3)
	if _, err := svc.db.Exec(`
		INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, execID, "Other", "Other", "", "error", "boom", "", time.Now()); err != nil {
		t.Fatalf("seed error log: %v", err)
	}

	resp, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, NodeID: "Other", Order: "asc", Limit: 10, AfterID: ids[0],
	})
	if err != nil {
		t.Fatalf("filtered after_id: %v", err)
	}
	got := logMessages(t, resp)
	if len(got) != 1 || got[0] != "boom" {
		t.Fatalf("节点过滤 + 游标 = %v", got)
	}
}

// offset 口径保留（CLI / 旧客户端）：行为与改动前一致
func TestGetExecutionLogs_OffsetStillSupported(t *testing.T) {
	svc, execID := newLogCursorTestService(t)
	seedLogs(t, svc, execID, 5)

	resp, err := svc.GetExecutionLogs(ExecutionLogQuery{
		ExecutionID: execID, Order: "asc", Limit: 2, Offset: 2,
	})
	if err != nil {
		t.Fatalf("offset: %v", err)
	}
	got := logMessages(t, resp)
	if len(got) != 2 || got[0] != "line-2" || got[1] != "line-3" {
		t.Fatalf("offset 分页 = %v", got)
	}
	if resp["offset"] != 2 {
		t.Fatalf("offset 应回显 2, got %v", resp["offset"])
	}
}

// 环形缓冲区游标回放：只回放 id 更大的条目；无 id 的旧条目保守保留（宁重复不漏）
func TestLogRingBufferSince(t *testing.T) {
	ring := NewLogRingBuffer(10)
	ring.Append(1, map[string]interface{}{"id": int64(1), "message": "a"})
	ring.Append(1, map[string]interface{}{"id": int64(2), "message": "b"})
	ring.Append(1, map[string]interface{}{"message": "no-id"})
	ring.Append(1, map[string]interface{}{"id": 4, "message": "c"}) // int 也认

	if got := ring.Since(1, 0); len(got) != 4 {
		t.Fatalf("after_id=0 应等价 Recent, got %d", len(got))
	}
	got := ring.Since(1, 2)
	if len(got) != 2 {
		t.Fatalf("Since(2) 应只剩 2 条（无 id 的 + id=4）, got %d: %v", len(got), got)
	}
	if got[0]["message"] != "no-id" || got[1]["message"] != "c" {
		t.Fatalf("Since 顺序/内容不对: %v", got)
	}

	var nilRing *LogRingBuffer
	if nilRing.Since(1, 2) != nil {
		t.Fatalf("nil ring Since 应返回 nil")
	}
}
