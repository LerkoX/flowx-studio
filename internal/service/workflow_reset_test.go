package service

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"gopkg.in/yaml.v3"
)

// ResetExecutionFromNode（从指定节点重置重跑）服务层测试：
// DB 节点记录/metadata/快照三层一致性 + 错误路径。

// resetSvcSnapshot 构造 A→B→C 链的物化快照（节点终态可配），
// 与引擎 ExportConfig 导出格式一致（runtime 字段承载节点终态）
func resetSvcSnapshot(statuses map[string]string) string {
	node := func(id string) string {
		rt := ""
		if s := statuses[id]; s != "" {
			rt = fmt.Sprintf("\n    runtime:\n      status: %s", s)
		}
		return fmt.Sprintf(`  %s:
    id: %s
    name: %s
    executor: local
    image: ""
    steps:
      - name: step1
        run: echo %s%s`, id, id, id, id, rt)
	}
	return `Version: "1.0"
Name: reset-svc-test
Executors:
  local:
    type: local
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> C
    C --> [*]
Nodes:
` + node("A") + "\n" + node("B") + "\n" + node("C") + "\n"
}

// seedResetSvc 建 service + 种一条已完成的执行（含快照/节点记录/metadata）
func seedResetSvc(t *testing.T, meta map[string]interface{}) (*WorkflowService, int64) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	database, err := db.New(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	if _, err := database.Exec(`INSERT INTO workflows (name, yaml_config) VALUES ('wf', 'Name: wf')`); err != nil {
		t.Fatal(err)
	}
	snap := resetSvcSnapshot(map[string]string{"A": "SUCCESS", "B": "SUCCESS", "C": "SUCCESS"})
	res, err := database.Exec(
		`INSERT INTO executions (workflow_id, status, runtime_yaml) VALUES (1, 'success', ?)`, snap)
	if err != nil {
		t.Fatal(err)
	}
	execID, _ := res.LastInsertId()
	for _, nid := range []string{"A", "B", "C"} {
		out := fmt.Sprintf(`{"text": "%s-out"}`, nid)
		if _, err := database.Exec(
			`INSERT INTO execution_nodes (execution_id, node_id, status, output) VALUES (?, ?, 'success', ?)`,
			execID, nid, out); err != nil {
			t.Fatal(err)
		}
	}
	if meta != nil {
		raw, _ := json.Marshal(map[string]interface{}{"status": "success", "metadata": meta})
		if _, err := database.Exec(`UPDATE executions SET metadata_json = ? WHERE id = ?`, string(raw), execID); err != nil {
			t.Fatal(err)
		}
	}

	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := &WorkflowService{
		db:          database,
		runtime:     rt,
		eventBus:    event.NewBus(),
		logRing:     NewLogRingBuffer(100),
		metaCache:   make(map[int64]map[string]interface{}),
		previewSrcs: make(map[string]*previewSource),
	}
	return svc, execID
}

// 场景①：主路径——从 B 重置：返回集合、DB 节点记录、metadata 剪枝、快照状态
func TestResetExecutionFromNode_HappyPath(t *testing.T) {
	svc, execID := seedResetSvc(t, map[string]interface{}{
		"A.text": "a-out", "B.text": "b-out", "C.text": "c-out", "other": 1,
	})

	reset, err := svc.ResetExecutionFromNode(execID, "B")
	if err != nil {
		t.Fatalf("ResetExecutionFromNode: %v", err)
	}
	if len(reset) != 2 || reset[0] != "B" || reset[1] != "C" {
		t.Fatalf("reset = %v, want [B C]", reset)
	}

	// DB 节点记录：B/C → pending 且 output 清空；A 保持 success 带输出
	rows, err := svc.db.Query(`SELECT node_id, status, output FROM execution_nodes WHERE execution_id = ? ORDER BY node_id`, execID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	got := map[string][2]string{}
	for rows.Next() {
		var nid, st string
		var out *string
		if err := rows.Scan(&nid, &st, &out); err != nil {
			t.Fatal(err)
		}
		o := "<nil>"
		if out != nil {
			o = *out
		}
		got[nid] = [2]string{st, o}
	}
	if got["A"][0] != "success" || got["A"][1] == "<nil>" {
		t.Errorf("A 应保持 success 带输出，got %v", got["A"])
	}
	for _, nid := range []string{"B", "C"} {
		if got[nid][0] != "pending" || got[nid][1] != "<nil>" {
			t.Errorf("%s 应 pending 且输出清空，got %v", nid, got[nid])
		}
	}

	// metadata 剪枝：B./C. 键删除，A./other 保留
	var metaJSON string
	if err := svc.db.Get(&metaJSON, `SELECT metadata_json FROM executions WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	var snap map[string]interface{}
	if err := json.Unmarshal([]byte(metaJSON), &snap); err != nil {
		t.Fatal(err)
	}
	meta, _ := snap["metadata"].(map[string]interface{})
	for _, k := range []string{"B.text", "C.text"} {
		if _, ok := meta[k]; ok {
			t.Errorf("metadata 键 %s 应被清除", k)
		}
	}
	for _, k := range []string{"A.text", "other"} {
		if _, ok := meta[k]; !ok {
			t.Errorf("metadata 键 %s 应保留", k)
		}
	}

	// 快照：B/C runtime 清除，A 保留 SUCCESS
	var rtYAML string
	if err := svc.db.Get(&rtYAML, `SELECT runtime_yaml FROM executions WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Nodes map[string]struct {
			Runtime *struct {
				Status string `yaml:"status"`
			} `yaml:"runtime"`
		} `yaml:"Nodes"`
	}
	if err := yaml.Unmarshal([]byte(rtYAML), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Nodes["A"].Runtime == nil || doc.Nodes["A"].Runtime.Status != "SUCCESS" {
		t.Errorf("快照 A 应保留 SUCCESS runtime")
	}
	for _, nid := range []string{"B", "C"} {
		if doc.Nodes[nid].Runtime != nil {
			t.Errorf("快照 %s runtime 应为 nil（已重置）", nid)
		}
	}
}

// 场景②：运行中/暂停的执行拒绝重置
func TestResetExecutionFromNode_RejectsActive(t *testing.T) {
	for _, st := range []string{"running", "pending", "paused"} {
		t.Run(st, func(t *testing.T) {
			svc, execID := seedResetSvc(t, nil)
			if _, err := svc.db.Exec(`UPDATE executions SET status = ? WHERE id = ?`, st, execID); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.ResetExecutionFromNode(execID, "B"); err == nil ||
				!strings.Contains(err.Error(), "cannot reset") {
				t.Fatalf("status=%s 应拒绝重置，got %v", st, err)
			}
		})
	}
}

// 场景③：无快照（runtime_yaml 为空）拒绝
func TestResetExecutionFromNode_NoSnapshot(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	if _, err := svc.db.Exec(`UPDATE executions SET runtime_yaml = NULL WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResetExecutionFromNode(execID, "B"); err == nil ||
		!strings.Contains(err.Error(), "no runtime snapshot") {
		t.Fatalf("无快照应拒绝，got %v", err)
	}
}

// 场景④：节点不存在 / 空节点 ID 拒绝
func TestResetExecutionFromNode_BadNode(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	if _, err := svc.ResetExecutionFromNode(execID, ""); err == nil {
		t.Fatal("空节点 ID 应报错")
	}
	if _, err := svc.ResetExecutionFromNode(execID, "ZZZ"); err == nil {
		t.Fatal("不存在的节点应报错")
	}
}

// 场景⑤：重置叶子节点只影响自身；无 metadata 时静默跳过剪枝
func TestResetExecutionFromNode_LeafOnly(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	reset, err := svc.ResetExecutionFromNode(execID, "C")
	if err != nil {
		t.Fatalf("ResetExecutionFromNode: %v", err)
	}
	if len(reset) != 1 || reset[0] != "C" {
		t.Fatalf("reset = %v, want [C]", reset)
	}
	var st string
	if err := svc.db.Get(&st, `SELECT status FROM execution_nodes WHERE execution_id = ? AND node_id = 'B'`, execID); err != nil {
		t.Fatal(err)
	}
	if st != "success" {
		t.Errorf("B 应保持 success，got %s", st)
	}
}

// 场景⑥：执行不存在 → 透传查询错误
func TestResetExecutionFromNode_ExecNotFound(t *testing.T) {
	svc, _ := seedResetSvc(t, nil)
	if _, err := svc.ResetExecutionFromNode(999999, "B"); err == nil {
		t.Fatal("不存在的执行应报错")
	}
}

// 场景⑦：metadata_json 为坏 JSON 时剪枝静默容错（不中断重置主流程）
func TestResetExecutionFromNode_BadMetadataJSON(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	if _, err := svc.db.Exec(`UPDATE executions SET metadata_json = '{broken' WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResetExecutionFromNode(execID, "B"); err != nil {
		t.Fatalf("坏 metadata_json 不应阻塞重置，got %v", err)
	}
}

// 场景⑧：内存 metaCache 同步剪枝
func TestResetExecutionFromNode_MetaCachePruned(t *testing.T) {
	svc, execID := seedResetSvc(t, map[string]interface{}{"B.text": "b-out"})
	svc.metaCache[execID] = map[string]interface{}{
		"status": "success",
		"metadata": map[string]interface{}{
			"A.text": "a-out", "B.text": "b-out", "C.text": "c-out",
		},
	}
	if _, err := svc.ResetExecutionFromNode(execID, "B"); err != nil {
		t.Fatalf("ResetExecutionFromNode: %v", err)
	}
	meta, _ := svc.metaCache[execID]["metadata"].(map[string]interface{})
	if _, ok := meta["B.text"]; ok {
		t.Error("metaCache 的 B.text 应被剪枝")
	}
	if _, ok := meta["C.text"]; ok {
		t.Error("metaCache 的 C.text 应被剪枝")
	}
	if _, ok := meta["A.text"]; !ok {
		t.Error("metaCache 的 A.text 应保留")
	}
}

// 场景⑨：pruneResetNodesMetadata 边界——空节点列表/无 metadata/无缓存不 panic
func TestPruneResetNodesMetadata_Edge(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	svc.pruneResetNodesMetadata(execID, nil)              // 空列表直接返回
	svc.pruneResetNodesMetadata(999999, []string{"A"})    // 执行不存在（DB 查询失败路径）
	svc.pruneResetNodesMetadata(execID, []string{"ZZZ"})  // 键不存在（无副作用）
}

// 场景⑩：快照损坏（坏 YAML）→ LoadExecution 失败透传
func TestResetExecutionFromNode_CorruptSnapshot(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	if _, err := svc.db.Exec(`UPDATE executions SET runtime_yaml = ': broken' WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResetExecutionFromNode(execID, "B"); err == nil {
		t.Fatal("损坏快照应报错")
	}
}

// 场景⑪：execution_nodes 表故障 → 节点记录更新失败透传
func TestResetExecutionFromNode_NodeRecordUpdateFails(t *testing.T) {
	svc, execID := seedResetSvc(t, nil)
	if _, err := svc.db.Exec(`DROP TABLE execution_nodes`); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResetExecutionFromNode(execID, "B"); err == nil ||
		!strings.Contains(err.Error(), "reset node records") {
		t.Fatalf("节点记录更新失败应透传，got %v", err)
	}
}
