package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"github.com/LerkoX/flowx-studio/internal/service"
	"github.com/gin-gonic/gin"
)

// 快照 API 的路由与响应形状 / 错误码映射（契约 §5）。

func newSnapshotRouter(t *testing.T) (*gin.Engine, *service.WorkflowService, *db.DB) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := service.NewWorkflowService(database, rt, event.NewBus(), nil)
	router := gin.New()
	NewWorkflowHandler(svc).RegisterRoutes(router.Group("/api/v1"))
	return router, svc, database
}

func doJSON(router *gin.Engine, method, target, body string) *httptest.ResponseRecorder {
	var reader *strings.Reader
	if body == "" {
		reader = strings.NewReader("")
	} else {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, target, reader)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	return w
}

// ① workflow 快照全链路：create 产生 rev1 → PUT 产生 rev2 → 列表/详情/diff/restore
func TestWorkflowSnapshotAPI_Flow(t *testing.T) {
	router, _, _ := newSnapshotRouter(t)

	y1 := `{"name":"wf","yamlConfig":"Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: a\n    steps:\n      - name: run\n        run: echo a\n","status":"draft"}`
	w := doJSON(router, http.MethodPost, "/api/v1/workflows", y1)
	if w.Code != http.StatusOK {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}

	y2 := `{"name":"wf","yamlConfig":"Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: b\n    steps:\n      - name: run\n        run: echo a\n","status":"draft"}`
	if w = doJSON(router, http.MethodPut, "/api/v1/workflows/1", y2); w.Code != http.StatusOK {
		t.Fatalf("update = %d: %s", w.Code, w.Body.String())
	}

	// 列表
	w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots?with_stat=true", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var listBody struct {
		Code int `json:"code"`
		Data struct {
			Total    int `json:"total"`
			Page     int `json:"page"`
			PageSize int `json:"pageSize"`
			Items    []struct {
				Revision int64           `json:"revision"`
				Source   string          `json:"source"`
				Sha256   string          `json:"sha256"`
				Size     int             `json:"size"`
				DiffStat *model.DiffStat `json:"diffStat"`
			} `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &listBody); err != nil {
		t.Fatalf("list unmarshal: %v (%s)", err, w.Body.String())
	}
	if listBody.Data.Total != 2 || len(listBody.Data.Items) != 2 {
		t.Fatalf("list = %+v, want total=2", listBody.Data)
	}
	if listBody.Data.Items[0].Revision != 2 || listBody.Data.Items[0].Source != "edit" {
		t.Fatalf("first item = %+v", listBody.Data.Items[0])
	}
	if listBody.Data.Items[1].Source != "create" || listBody.Data.Items[1].DiffStat != nil {
		t.Fatalf("second item = %+v (oldest should have nil diffStat)", listBody.Data.Items[1])
	}
	if listBody.Data.Items[0].DiffStat == nil || listBody.Data.Items[0].DiffStat.Added != 1 {
		t.Fatalf("rev2 diffStat = %+v", listBody.Data.Items[0].DiffStat)
	}

	// 详情（含 yaml）
	w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots/1", "")
	var getBody struct {
		Code int `json:"code"`
		Data struct {
			Revision int64  `json:"revision"`
			Source   string `json:"source"`
			Sha256   string `json:"sha256"`
			YAML     string `json:"yaml"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &getBody); err != nil {
		t.Fatalf("get unmarshal: %v (%s)", err, w.Body.String())
	}
	if getBody.Data.Revision != 1 || !strings.Contains(getBody.Data.YAML, "name: a") {
		t.Fatalf("get = %+v", getBody.Data)
	}

	// diff（rev1 vs 当前活内容）
	w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots/1/diff", "")
	var diffBody struct {
		Code int                `json:"code"`
		Data service.DiffResult `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &diffBody); err != nil {
		t.Fatalf("diff unmarshal: %v (%s)", err, w.Body.String())
	}
	if diffBody.Data.FromRevision != 1 || diffBody.Data.ToRevision != 0 {
		t.Fatalf("diff from/to = %d/%d", diffBody.Data.FromRevision, diffBody.Data.ToRevision)
	}
	if !strings.Contains(diffBody.Data.Diff, "-    name: a") || !strings.Contains(diffBody.Data.Diff, "+    name: b") {
		t.Fatalf("diff text wrong:\n%s", diffBody.Data.Diff)
	}

	// diff：against 指定目标版本
	w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots/2/diff?against=1", "")
	if err := json.Unmarshal(w.Body.Bytes(), &diffBody); err != nil {
		t.Fatalf("diff(against) unmarshal: %v", err)
	}
	if diffBody.Data.FromRevision != 2 || diffBody.Data.ToRevision != 1 {
		t.Fatalf("diff(against) from/to = %d/%d, want 2/1", diffBody.Data.FromRevision, diffBody.Data.ToRevision)
	}

	// against=0 显式非法
	if w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots/2/diff?against=0", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("against=0 should 400, got %d", w.Code)
	}
	// page_size 超 100
	if w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots?page_size=101", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("page_size=101 should 400, got %d", w.Code)
	}

	// restore 到 rev1
	w = doJSON(router, http.MethodPost, "/api/v1/workflows/1/snapshots/1/restore", `{"note":"back"}`)
	var restoreBody struct {
		Code int `json:"code"`
		Data struct {
			ID       int64 `json:"id"`
			Restored bool  `json:"restored"`
			Deduped  bool  `json:"deduped"`
			Revision int64 `json:"revision"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &restoreBody); err != nil {
		t.Fatalf("restore unmarshal: %v (%s)", err, w.Body.String())
	}
	if !restoreBody.Data.Restored || restoreBody.Data.Revision != 3 {
		t.Fatalf("restore = %+v, want revision=3", restoreBody.Data)
	}

	// restore 后 workflow 内容回到 rev1
	w = doJSON(router, http.MethodGet, "/api/v1/workflows/1", "")
	if !strings.Contains(w.Body.String(), "name: a") {
		t.Fatalf("workflow content should be restored to rev1: %s", w.Body.String())
	}

	// 不存在的版本 → 404
	if w = doJSON(router, http.MethodGet, "/api/v1/workflows/1/snapshots/999", ""); w.Code != http.StatusNotFound {
		t.Fatalf("missing revision should 404, got %d", w.Code)
	}
	if w = doJSON(router, http.MethodPost, "/api/v1/workflows/1/snapshots/999/restore", ""); w.Code != http.StatusNotFound {
		t.Fatalf("missing revision restore should 404, got %d", w.Code)
	}
	// 不存在的 workflow → 404
	if w = doJSON(router, http.MethodGet, "/api/v1/workflows/999/snapshots", ""); w.Code != http.StatusNotFound {
		t.Fatalf("missing workflow should 404, got %d", w.Code)
	}
}

// ② execution 快照 API：列表/详情/restore（running 拒绝 409 / 无快照 400）
func TestExecutionSnapshotAPI_Flow(t *testing.T) {
	router, svc, database := newSnapshotRouter(t)

	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config) VALUES (1, 'wf', 'Name: wf')`); err != nil {
		t.Fatal(err)
	}
	snap := `Version: "1.0"
Name: t
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A:
    id: A
    name: A
    executor: local
    image: ""
    steps:
      - name: step1
        run: echo A
    runtime:
      id: rt-a
      status: SUCCESS
  B:
    id: B
    name: B
    executor: local
    image: ""
    steps:
      - name: step1
        run: echo B
    runtime:
      id: rt-b
      status: SUCCESS
Executors:
  local:
    type: local
`
	if _, err := database.Exec(
		`INSERT INTO executions (id, workflow_id, status, runtime_yaml) VALUES (98, 1, 'success', ?)`, snap); err != nil {
		t.Fatal(err)
	}
	for _, nid := range []string{"A", "B"} {
		if _, err := database.Exec(
			`INSERT INTO execution_nodes (execution_id, node_id, status) VALUES (98, ?, 'success')`, nid); err != nil {
			t.Fatal(err)
		}
	}
	// 版本链两版：rev1 = 原图；rev2 = 改 B 步骤的图（语义即当前内容）
	snaps := svc.Snapshots()
	stripped := runtime.StripRuntimeSections(snap)
	if _, err := snaps.Record(nil, "execution", 98, stripped, "run", ""); err != nil {
		t.Fatal(err)
	}
	rev2 := strings.Replace(stripped, "run: echo B", "run: echo B2", 1)
	if _, err := snaps.Record(nil, "execution", 98, rev2, "continue", ""); err != nil {
		t.Fatal(err)
	}
	// 模拟「rev2 图上跑过」：runtime_yaml 已是 rev2 内容（带节点终态）
	if _, err := database.Exec(`UPDATE executions SET runtime_yaml = ? WHERE id = 98`,
		strings.Replace(snap, "run: echo B", "run: echo B2", 1)); err != nil {
		t.Fatal(err)
	}

	// 列表
	w := doJSON(router, http.MethodGet, "/api/v1/executions/98/snapshots", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var listBody struct {
		Data struct {
			Total int `json:"total"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &listBody); err != nil {
		t.Fatalf("unmarshal: %v (%s)", err, w.Body.String())
	}
	if listBody.Data.Total != 2 {
		t.Fatalf("total = %d, want 2", listBody.Data.Total)
	}

	// 无快照的执行 → diff 404（无活内容可比）
	if _, err := database.Exec(`INSERT INTO executions (id, workflow_id, status) VALUES (99, 1, 'success')`); err != nil {
		t.Fatal(err)
	}
	if w = doJSON(router, http.MethodGet, "/api/v1/executions/99/snapshots", ""); w.Code != http.StatusOK {
		t.Fatalf("list of snapshotless exec should 200-empty, got %d", w.Code)
	}
	if w = doJSON(router, http.MethodGet, "/api/v1/executions/99/snapshots/1/diff", ""); w.Code != http.StatusNotFound {
		t.Fatalf("diff without live content should 404, got %d", w.Code)
	}

	// restore 到 rev1（当前是 rev2 语义 → B 被改 → reset [B]）
	w = doJSON(router, http.MethodPost, "/api/v1/executions/98/snapshots/1/restore", "")
	var restoreBody struct {
		Code int `json:"code"`
		Data struct {
			ExecutionID int64    `json:"executionId"`
			Restored    bool     `json:"restored"`
			Deduped     bool     `json:"deduped"`
			Revision    int64    `json:"revision"`
			ResetNodes  []string `json:"resetNodes"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &restoreBody); err != nil {
		t.Fatalf("restore unmarshal: %v (%s)", err, w.Body.String())
	}
	if !restoreBody.Data.Restored || restoreBody.Data.Revision != 3 {
		t.Fatalf("restore = %+v, want revision=3", restoreBody.Data)
	}
	if len(restoreBody.Data.ResetNodes) != 1 || restoreBody.Data.ResetNodes[0] != "B" {
		t.Fatalf("resetNodes = %v, want [B]", restoreBody.Data.ResetNodes)
	}

	// running 拒绝 → 409
	if _, err := database.Exec(`UPDATE executions SET status = 'running' WHERE id = 98`); err != nil {
		t.Fatal(err)
	}
	w = doJSON(router, http.MethodPost, "/api/v1/executions/98/snapshots/1/restore", "")
	if w.Code != http.StatusConflict {
		t.Fatalf("running restore should 409, got %d: %s", w.Code, w.Body.String())
	}

	// 无运行时快照 → 400
	if _, err := database.Exec(`UPDATE executions SET status = 'success', runtime_yaml = NULL WHERE id = 99`); err != nil {
		t.Fatal(err)
	}
	if w = doJSON(router, http.MethodPost, "/api/v1/executions/99/snapshots/1/restore", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("no-snapshot restore should 400, got %d", w.Code)
	}
}
