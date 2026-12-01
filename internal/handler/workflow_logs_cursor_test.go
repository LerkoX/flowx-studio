package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"
)

// 日志接口的游标参数解析（契约）：before_id / after_id 为新增可选参数，
// 缺省时等价于旧的 offset 分页（向后兼容）。

func TestExecutionLogsAPI_CursorParams(t *testing.T) {
	router, _, database := newSnapshotRouter(t)

	// 预置一次执行与 5 条日志
	if _, err := database.Exec("INSERT INTO workflows (id, name, yaml_config) VALUES (1, 't', 'Name: t')"); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	if _, err := database.Exec("INSERT INTO executions (id, workflow_id) VALUES (700, 1)"); err != nil {
		t.Fatalf("seed execution: %v", err)
	}
	ids := make([]int64, 0, 5)
	for i := 0; i < 5; i++ {
		res, err := database.Exec(`
			INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, 700, "Node", "Node", "", "info", fmt.Sprintf("line-%d", i), "", time.Now())
		if err != nil {
			t.Fatalf("seed log %d: %v", i, err)
		}
		id, _ := res.LastInsertId()
		ids = append(ids, id)
	}

	type logsResp struct {
		Code int `json:"code"`
		Data struct {
			Items []struct {
				ID      int64  `json:"id"`
				Message string `json:"message"`
			} `json:"items"`
			Total    int   `json:"total"`
			HasMore  bool  `json:"has_more"`
			BeforeID int64 `json:"before_id"`
			AfterID  int64 `json:"after_id"`
		} `json:"data"`
	}

	// ① before_id：只取更早的日志（desc）
	w := doJSON(router, http.MethodGet,
		fmt.Sprintf("/api/v1/executions/700/logs?order=desc&limit=2&before_id=%d", ids[3]), "")
	if w.Code != http.StatusOK {
		t.Fatalf("before_id 请求失败: %d %s", w.Code, w.Body.String())
	}
	var r1 logsResp
	if err := json.Unmarshal(w.Body.Bytes(), &r1); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(r1.Data.Items) != 2 || r1.Data.Items[0].ID != ids[2] || r1.Data.Items[1].ID != ids[1] {
		t.Fatalf("before_id 分页结果不对: %+v", r1.Data.Items)
	}
	if r1.Data.BeforeID != ids[3] {
		t.Fatalf("before_id 应回显, got %d", r1.Data.BeforeID)
	}
	if !r1.Data.HasMore {
		t.Fatalf("还有 line-0 未加载，has_more 应为 true")
	}
	if r1.Data.Total != 5 {
		t.Fatalf("total 应为过滤集总数 5, got %d", r1.Data.Total)
	}

	// ② after_id：只取更新的日志（补缺口）
	w = doJSON(router, http.MethodGet,
		fmt.Sprintf("/api/v1/executions/700/logs?order=asc&limit=10&after_id=%d", ids[2]), "")
	var r2 logsResp
	if err := json.Unmarshal(w.Body.Bytes(), &r2); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(r2.Data.Items) != 2 || r2.Data.Items[0].ID != ids[3] || r2.Data.Items[1].ID != ids[4] {
		t.Fatalf("after_id 缺口补齐结果不对: %+v", r2.Data.Items)
	}

	// ③ 不传游标：旧的 offset 分页行为不变
	w = doJSON(router, http.MethodGet, "/api/v1/executions/700/logs?order=asc&limit=2&offset=1", "")
	var r3 logsResp
	if err := json.Unmarshal(w.Body.Bytes(), &r3); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(r3.Data.Items) != 2 || r3.Data.Items[0].ID != ids[1] {
		t.Fatalf("offset 分页应保持原行为: %+v", r3.Data.Items)
	}

	// ④ 非法游标 / 互斥组合 → 400（不退化成「从头发」，否则前端会重复加载）
	for _, target := range []string{
		"/api/v1/executions/700/logs?before_id=abc",
		"/api/v1/executions/700/logs?after_id=-3",
		fmt.Sprintf("/api/v1/executions/700/logs?before_id=%d&after_id=%d", ids[1], ids[2]),
	} {
		if w := doJSON(router, http.MethodGet, target, ""); w.Code != http.StatusBadRequest {
			t.Fatalf("%s 应返回 400, got %d (%s)", target, w.Code, w.Body.String())
		}
	}

	// ⑤ 不存在的执行：空集而不是报错（运行刚开始还没有日志是正常的）
	w = doJSON(router, http.MethodGet, "/api/v1/executions/999/logs?order=desc&limit=10", "")
	var r4 logsResp
	if err := json.Unmarshal(w.Body.Bytes(), &r4); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(r4.Data.Items) != 0 || r4.Data.HasMore {
		t.Fatalf("空执行应返回空集, got %+v", r4.Data)
	}
}
