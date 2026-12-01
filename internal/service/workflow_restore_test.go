package service

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"gopkg.in/yaml.v3"
)

// 快照写入口埋点与撤回（restore）的服务层测试。
// workflow：Create/Update/Delete 事务内埋点 + RestoreWorkflowSnapshot append-only 语义；
// execution：RestoreExecutionSnapshot 两步法（写回 + ResetFromNode）与状态闸门。

const restoreYAMLv1 = "Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: a\n    steps:\n      - name: run\n        run: echo a\n"
const restoreYAMLv2 = "Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: b\n    steps:\n      - name: run\n        run: echo a\n"
const restoreYAMLv3 = "Name: wf\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: c\n    steps:\n      - name: run\n        run: echo a\n"

// seedRestoreWorkflow 建 service（快照已装配）+ 经公开 API 产生三个版本
func seedRestoreWorkflow(t *testing.T) (*WorkflowService, *db.DB, int64) {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := NewWorkflowService(database, rt, event.NewBus(), nil)

	wf, err := svc.Create(&model.Workflow{Name: "wf", YAMLConfig: restoreYAMLv1, Status: "draft"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := svc.Update(wf.ID, &model.Workflow{Name: "wf", YAMLConfig: restoreYAMLv2, Status: "draft"}); err != nil {
		t.Fatalf("update v2: %v", err)
	}
	if err := svc.Update(wf.ID, &model.Workflow{Name: "wf", YAMLConfig: restoreYAMLv3, Status: "draft"}); err != nil {
		t.Fatalf("update v3: %v", err)
	}
	return svc, database, wf.ID
}

// ① 写入口埋点：create/edit 各产生一版、同内容去重、delete 级联清理
func TestWorkflowSnapshotEmbedPoints(t *testing.T) {
	svc, _, id := seedRestoreWorkflow(t)
	snaps := svc.Snapshots()

	if n := countSnapshots(t, snaps, "workflow", id); n != 3 {
		t.Fatalf("create+2 update should leave 3 versions, got %d", n)
	}
	first, _ := snaps.Get("workflow", id, 1)
	if first.Source != "create" {
		t.Fatalf("rev1 source = %s, want create", first.Source)
	}
	mid, _ := snaps.Get("workflow", id, 2)
	if mid.Source != "edit" {
		t.Fatalf("rev2 source = %s, want edit", mid.Source)
	}

	// 同内容连写 → 去重不产生新版本
	if err := svc.Update(id, &model.Workflow{Name: "wf", YAMLConfig: restoreYAMLv3, Status: "draft"}); err != nil {
		t.Fatalf("same-content update: %v", err)
	}
	if n := countSnapshots(t, snaps, "workflow", id); n != 3 {
		t.Fatalf("same-content update should dedup, got %d versions", n)
	}

	// Delete 级联清理快照
	if err := svc.Delete(id); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if n := countSnapshots(t, snaps, "workflow", id); n != 0 {
		t.Fatalf("delete should cascade snapshots, got %d", n)
	}
}

// ② workflow restore：追加 source=restore 新版本、内容等于目标、note 自动填
func TestWorkflowRestoreSnapshot_AppendsVersion(t *testing.T) {
	svc, _, id := seedRestoreWorkflow(t)

	res, err := svc.RestoreWorkflowSnapshot(id, 1, "")
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if !res.Restored || res.Deduped {
		t.Fatalf("result = %+v, want restored=true deduped=false", res)
	}
	if res.Revision != 4 {
		t.Fatalf("new revision = %d, want 4", res.Revision)
	}

	// workflow 内容已回到 v1
	wf, err := svc.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	if wf.YAMLConfig != restoreYAMLv1 {
		t.Fatalf("workflow yaml should equal rev1 content, got %q", wf.YAMLConfig)
	}

	// 新版本 source=restore、note 自动填
	latest, err := svc.Snapshots().Latest("workflow", id)
	if err != nil {
		t.Fatal(err)
	}
	if latest.Revision != 4 || latest.Source != "restore" {
		t.Fatalf("latest = rev%d(%s), want rev4(restore)", latest.Revision, latest.Source)
	}
	if latest.Note != "restored from rev 1" {
		t.Fatalf("note = %q", latest.Note)
	}

	// 再撤回到 rev4（内容 == 当前）→ 去重：不产生新版本
	res2, err := svc.RestoreWorkflowSnapshot(id, 4, "")
	if err != nil {
		t.Fatalf("restore to identical: %v", err)
	}
	if !res2.Deduped || res2.Revision != 0 {
		t.Fatalf("identical restore should dedup, got %+v", res2)
	}
	if n := countSnapshots(t, svc.Snapshots(), "workflow", id); n != 4 {
		t.Fatalf("deduped restore should not add version, got %d", n)
	}

	// 自定义 note
	if err := svc.Update(id, &model.Workflow{Name: "wf", YAMLConfig: restoreYAMLv2, Status: "draft"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RestoreWorkflowSnapshot(id, 1, "back to v1 on purpose"); err != nil {
		t.Fatal(err)
	}
	latest, _ = svc.Snapshots().Latest("workflow", id)
	if latest.Note != "back to v1 on purpose" {
		t.Fatalf("custom note lost: %q", latest.Note)
	}
}

// ③ workflow restore 错误路径：版本不存在 / workflow 不存在 / 旧 YAML 不满足当前校验
func TestWorkflowRestoreSnapshot_Errors(t *testing.T) {
	svc, database, id := seedRestoreWorkflow(t)

	if _, err := svc.RestoreWorkflowSnapshot(id, 99, ""); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("missing revision should be ErrSnapshotNotFound, got %v", err)
	}
	if _, err := svc.RestoreWorkflowSnapshot(999999, 1, ""); err == nil ||
		!strings.Contains(err.Error(), "not found") {
		t.Fatalf("missing workflow should 404-ish, got %v", err)
	}

	// 校验拒绝：直接往版本链塞一份当前校验不过的内容（模拟校验规则收紧），
	// restore 走 validator 必须失败而非静默写入
	if _, err := svc.Snapshots().Record(nil, "workflow", id, "Name: broken\n", "edit", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RestoreWorkflowSnapshot(id, 4, ""); err == nil ||
		!strings.Contains(err.Error(), "validation failed") {
		t.Fatalf("invalid old yaml must fail validation, got %v", err)
	}
	// 失败后内容未被破坏
	wf, _ := svc.Get(id)
	if wf.YAMLConfig != restoreYAMLv3 {
		t.Fatalf("failed restore must not touch content, got %q", wf.YAMLConfig)
	}
	_ = database
}

// ---------- execution restore（两步法） ----------

// restoreExecCurrentYAML restore 测试的"当前图"：B/C 步骤为 echo B2/C2、
// 三节点 SUCCESS 终态（模拟「rev2 图上跑过」），并按生产口径注入运行时上下文
// （runWorkflow 落 runtime_yaml 前必经 InjectRuntimeContext，节点带 config.env）
func restoreExecCurrentYAML() string {
	base := strings.ReplaceAll(strings.ReplaceAll(
		resetSvcSnapshot(map[string]string{"A": "SUCCESS", "B": "SUCCESS", "C": "SUCCESS"}),
		"echo B", "echo B2"), "echo C", "echo C2")
	injected, err := runtime.InjectRuntimeContext(base, 98)
	if err != nil {
		panic(err)
	}
	return injected
}

// seedRestoreExec 建 service（快照已装配）+ 一条已完成的 A→B→C 执行：
// DB 快照带节点终态、版本链已有两版（rev1=原始图 / rev2=修改 B、C 步骤的图）
func seedRestoreExec(t *testing.T) (*WorkflowService, *SnapshotService, int64) {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(
		`INSERT INTO workflows (id, name, description, intent, yaml_config) VALUES (1, 'wf', '', '', 'Name: wf')`); err != nil {
		t.Fatal(err)
	}

	// 当前 DB 快照：B/C 步骤为 echo B2/C2 且三节点均已执行成功（模拟「有人在 rev2 图上跑过」）
	current := restoreExecCurrentYAML()
	res, err := database.Exec(
		`INSERT INTO executions (id, workflow_id, status, runtime_yaml) VALUES (98, 1, 'success', ?)`, current)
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
	raw := `{"status":"success","metadata":{"A.text":"a-out","B.text":"b-out","C.text":"c-out"}}`
	if _, err := database.Exec(`UPDATE executions SET metadata_json = ? WHERE id = ?`, raw, execID); err != nil {
		t.Fatal(err)
	}

	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := NewWorkflowService(database, rt, event.NewBus(), nil)
	snaps := svc.Snapshots()

	// rev1：原始图（B=echo B、C=echo C）。生产口径：run 埋点记录的是
	// 注入运行时上下文后配置的剥离形态
	origInjected, err := runtime.InjectRuntimeContext(resetSvcSnapshot(nil), execID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := snaps.Record(nil, "execution", execID, runtime.StripRuntimeSections(origInjected), "run", ""); err != nil {
		t.Fatal(err)
	}
	// rev2：修改 B/C 步骤的图（即当前 runtime_yaml 的剥离形态）
	if _, err := snaps.Record(nil, "execution", execID, runtime.StripRuntimeSections(current), "continue", ""); err != nil {
		t.Fatal(err)
	}
	return svc, snaps, execID
}

// ④ execution restore 两步法主路径：受影响节点 {B} → 引擎重置 [B,C]、
// 图写回 rev1、DB 节点记录重置、metadata 剪枝、追加 source=restore 版本
func TestExecutionRestoreSnapshot_TwoStep(t *testing.T) {
	svc, snaps, execID := seedRestoreExec(t)

	res, err := svc.RestoreExecutionSnapshot(execID, 1, "", "")
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if res.Deduped || res.Revision != 3 {
		t.Fatalf("result = %+v, want deduped=false revision=3", res)
	}
	// B 步骤定义变化 → affected={B}；C 定义未变但属 B 下游 → 引擎重置并集 [B C]
	if len(res.ResetNodes) != 2 || res.ResetNodes[0] != "B" || res.ResetNodes[1] != "C" {
		t.Fatalf("resetNodes = %v, want [B C]", res.ResetNodes)
	}

	// 快照写回 rev1 图：runtime_yaml 应含 echo B（rev1 的步骤定义）
	var rtYAML string
	if err := svc.db.Get(&rtYAML, `SELECT runtime_yaml FROM executions WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rtYAML, "echo B\n") {
		t.Fatalf("runtime_yaml should contain rev1 step 'echo B':\n%s", rtYAML)
	}
	// A 终态保留，B/C 已重置（无 runtime 段）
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
		t.Errorf("A should keep SUCCESS runtime")
	}
	for _, nid := range []string{"B", "C"} {
		// 引擎 ModifyGraph 替换后的新节点 runtime 为 UNKNOWN（等价未执行，
		// Rerun 会重跑）；不得残留 SUCCESS
		rt := doc.Nodes[nid].Runtime
		if rt != nil && rt.Status == "SUCCESS" {
			t.Errorf("%s runtime should not stay SUCCESS after restore, got %s", nid, rt.Status)
		}
	}

	// DB 节点记录：A 保持 success 带输出；B/C → pending 输出清空
	var outB, outA *string
	var stB string
	if err := svc.db.Get(&stB, `SELECT status FROM execution_nodes WHERE execution_id = ? AND node_id = 'B'`, execID); err != nil {
		t.Fatal(err)
	}
	if stB != "pending" {
		t.Errorf("B record status = %s, want pending", stB)
	}
	if err := svc.db.Get(&outB, `SELECT output FROM execution_nodes WHERE execution_id = ? AND node_id = 'B'`, execID); err != nil {
		t.Fatal(err)
	}
	if outB != nil {
		t.Errorf("B output should be cleared, got %v", *outB)
	}
	if err := svc.db.Get(&outA, `SELECT output FROM execution_nodes WHERE execution_id = ? AND node_id = 'A'`, execID); err != nil {
		t.Fatal(err)
	}
	if outA == nil {
		t.Errorf("A output should survive")
	}

	// metadata 剪枝：B./C. 清除，A. 保留
	var metaJSON string
	if err := svc.db.Get(&metaJSON, `SELECT metadata_json FROM executions WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(metaJSON, `"B.text"`) || strings.Contains(metaJSON, `"C.text"`) {
		t.Errorf("B/C metadata keys should be pruned: %s", metaJSON)
	}
	if !strings.Contains(metaJSON, `"A.text"`) {
		t.Errorf("A metadata key should survive: %s", metaJSON)
	}

	// 版本链：rev3 = source=restore、note 自动填
	latest, err := snaps.Latest("execution", execID)
	if err != nil {
		t.Fatal(err)
	}
	if latest.Revision != 3 || latest.Source != "restore" || latest.Note != "restored from rev 1" {
		t.Fatalf("latest = rev%d(%s,%q)", latest.Revision, latest.Source, latest.Note)
	}
}

// seedRestoreExecLeaf 变体：仅 C 与 rev1 定义不同（A/B 与 rev1 一致），C 已执行成功。
// 自动计算的受影响集 = {C}；供 nodeOverride 覆盖测试使用
func seedRestoreExecLeaf(t *testing.T) (*WorkflowService, *SnapshotService, int64) {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config) VALUES (1, 'wf', 'Name: wf')`); err != nil {
		t.Fatal(err)
	}
	current := strings.ReplaceAll(
		resetSvcSnapshot(map[string]string{"A": "SUCCESS", "B": "SUCCESS", "C": "SUCCESS"}),
		"echo C\n", "echo C2\n")
	injected, err := runtime.InjectRuntimeContext(current, 98)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec(
		`INSERT INTO executions (id, workflow_id, status, runtime_yaml) VALUES (98, 1, 'success', ?)`, injected); err != nil {
		t.Fatal(err)
	}
	execID := int64(98)
	for _, nid := range []string{"A", "B", "C"} {
		if _, err := database.Exec(
			`INSERT INTO execution_nodes (execution_id, node_id, status) VALUES (?, ?, 'success')`,
			execID, nid); err != nil {
			t.Fatal(err)
		}
	}
	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := NewWorkflowService(database, rt, event.NewBus(), nil)
	// rev1 同样按生产口径记录注入后的剥离形态（与 current 的 config.env 对齐）
	origInjected, err := runtime.InjectRuntimeContext(resetSvcSnapshot(nil), execID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Snapshots().Record(nil, "execution", execID,
		runtime.StripRuntimeSections(origInjected), "run", ""); err != nil {
		t.Fatal(err)
	}
	return svc, svc.Snapshots(), execID
}

// ⑤ nodeOverride：跳过自动计算，以指定节点为唯一重置起点。
// 仅 C 与目标版本不同（自动起点应为 [C]），override 到 B：引擎重置 [B,C]，
// UpdateConfig 只需改 C（B 定义一致不进修改集）→ 引擎保护不拦截
func TestExecutionRestoreSnapshot_NodeOverride(t *testing.T) {
	svc, snaps, execID := seedRestoreExecLeaf(t)
	res, err := svc.RestoreExecutionSnapshot(execID, 1, "B", "")
	if err != nil {
		t.Fatalf("restore with node override: %v", err)
	}
	if len(res.ResetNodes) != 2 || res.ResetNodes[0] != "B" || res.ResetNodes[1] != "C" {
		t.Fatalf("resetNodes = %v, want [B C]", res.ResetNodes)
	}
	// 覆盖起点也走完整流程：写回 + 新版本
	if res.Deduped || res.Revision != 2 {
		t.Fatalf("result = %+v, want revision=2", res)
	}
	latest, _ := snaps.Latest("execution", execID)
	if latest.Source != "restore" {
		t.Fatalf("latest source = %s", latest.Source)
	}
}

// ⑥ 内容一致的目标 → dedup（无新版本），受影响集合为空
func TestExecutionRestoreSnapshot_Dedup(t *testing.T) {
	svc, snaps, execID := seedRestoreExec(t)
	// rev2 内容 == 当前剥离后内容
	res, err := svc.RestoreExecutionSnapshot(execID, 2, "", "")
	if err != nil {
		t.Fatalf("restore to identical: %v", err)
	}
	if !res.Deduped || res.Revision != 0 {
		t.Fatalf("should dedup, got %+v", res)
	}
	if len(res.ResetNodes) != 0 {
		t.Fatalf("no affected nodes expected, got %v", res.ResetNodes)
	}
	if n := countSnapshots(t, snaps, "execution", execID); n != 2 {
		t.Fatalf("deduped restore should not add version, got %d", n)
	}
}

// ⑦ 状态闸门：running/pending/paused 拒绝（ErrExecutionRunning）
func TestExecutionRestoreSnapshot_RejectsActive(t *testing.T) {
	for _, st := range []string{"running", "pending", "paused"} {
		t.Run(st, func(t *testing.T) {
			svc, _, execID := seedRestoreExec(t)
			if _, err := svc.db.Exec(`UPDATE executions SET status = ? WHERE id = ?`, st, execID); err != nil {
				t.Fatal(err)
			}
			_, err := svc.RestoreExecutionSnapshot(execID, 1, "", "")
			if !errors.Is(err, ErrExecutionRunning) {
				t.Fatalf("status=%s should reject with ErrExecutionRunning, got %v", st, err)
			}
		})
	}
}

// ⑧ 错误路径：无运行时快照 / 版本不存在 / 目标快照缺 Graph / 执行不存在。
// 每个检查用独立 seed（部分错误路径会改共享状态）
func TestExecutionRestoreSnapshot_Errors(t *testing.T) {
	t.Run("no runtime snapshot", func(t *testing.T) {
		svc, _, execID := seedRestoreExec(t)
		if _, err := svc.db.Exec(`UPDATE executions SET runtime_yaml = NULL WHERE id = ?`, execID); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.RestoreExecutionSnapshot(execID, 1, "", ""); err == nil ||
			!strings.Contains(err.Error(), "no runtime snapshot") {
			t.Fatalf("no snapshot should reject, got %v", err)
		}
	})

	t.Run("revision not found", func(t *testing.T) {
		svc, _, execID := seedRestoreExec(t)
		if _, err := svc.RestoreExecutionSnapshot(execID, 99, "", ""); !errors.Is(err, ErrSnapshotNotFound) {
			t.Fatalf("missing revision should be ErrSnapshotNotFound, got %v", err)
		}
	})

	t.Run("target without Graph", func(t *testing.T) {
		svc, snaps, execID := seedRestoreExec(t)
		// 目标缺 Graph → 受影响节点集计算失败（明确报错，禁止退化为全部重置）
		if _, err := snaps.Record(nil, "execution", execID, "Name: broken\n", "edit", ""); err != nil {
			t.Fatal(err)
		}
		_, err := svc.RestoreExecutionSnapshot(execID, 3, "", "")
		if err == nil || !strings.Contains(err.Error(), "Graph") {
			t.Fatalf("target without Graph should fail explicitly, got %v", err)
		}
	})

	t.Run("execution not found", func(t *testing.T) {
		svc, _, _ := seedRestoreExec(t)
		if _, err := svc.RestoreExecutionSnapshot(999999, 1, "", ""); err == nil ||
			!strings.Contains(err.Error(), "not found") {
			t.Fatalf("missing execution should 404-ish, got %v", err)
		}
	})
}

// ⑨ affectedNodes 判定：仅 target 有的节点不算 affected（新节点无需重置）
func TestResetRootsForRestore(t *testing.T) {
	current := "Name: t\nGraph: |\n  stateDiagram-v2\n    [*] --> A\n    A --> B\nNodes:\n  A:\n    name: a\n  B:\n    name: b\n"
	// target 给 B 换了步骤定义并新增 C：affected={B}（C 不算），root=[B]。
	// 注意 name 差异按引擎口径忽略（仅显示名变更不触发重置）
	target := "Name: t\nGraph: |\n  stateDiagram-v2\n    [*] --> A\n    A --> B\n    B --> C\nNodes:\n  A:\n    name: a\n  B:\n    name: b\n    steps:\n      - name: step1\n        run: echo b-new\n  C:\n    name: c\n"
	roots, err := resetRootsForRestore(current, target)
	if err != nil {
		t.Fatalf("resetRoots: %v", err)
	}
	if len(roots) != 1 || roots[0] != "B" {
		t.Fatalf("roots = %v, want [B]", roots)
	}

	// 无变化 → 空
	if roots, err := resetRootsForRestore(current, current); err != nil || len(roots) != 0 {
		t.Fatalf("identical should give no roots, got %v (%v)", roots, err)
	}

	// current 缺 Graph → 明确报错
	if _, err := resetRootsForRestore("Name: t\nNodes:\n  A:\n    name: a\n", target); err == nil {
		t.Fatal("missing Graph in current should fail")
	}
}

// ⑩ E1/E2 埋点（真实执行链路）：Run 启动产生 source=run 初始版本；
// 完成后引擎导出（节点 id 由引擎重新分配）与初始内容字节不同 → 追加 finish 版本
func TestExecutionSnapshotEmbedPoints_RunAndFinish(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	runnableYAML := `Name: snap-run
Graph: |
  stateDiagram-v2
  [*] --> A
  A --> [*]
Nodes:
  A:
    executor: local-shell
    steps:
      - name: run
        run: echo ok
Executors:
  local-shell:
    type: local
    config:
      shell: bash
`
	if _, err := database.Exec(
		"INSERT INTO workflows (id, name, description, intent, yaml_config, status) VALUES (1, 'snap-run', '', '', ?, 'draft')", runnableYAML); err != nil {
		t.Fatalf("seed workflow: %v", err)
	}
	rt := runtime.NewAdapter()
	t.Cleanup(rt.Stop)
	svc := NewWorkflowService(database, rt, event.NewBus(), nil)
	// 启动事件桥（生产由 main 装配）：引擎事件驱动 execution_nodes 落库与终态写入；
	// 测试不启动桥的话终态兜底会误判 failed（引擎实例完成后即删除，轮询可能错过终态）
	bridgeCtx, cancelBridge := context.WithCancel(context.Background())
	defer cancelBridge()
	svc.StartEventBridge(bridgeCtx)

	execID, _, err := svc.Run(1, nil, false)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	// 等待执行结束（echo 极快，本机执行器冷启动可能数秒）
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		var status string
		if err := database.Get(&status, "SELECT status FROM executions WHERE id = ?", execID); err == nil && status != "running" && status != "pending" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	// finish 导出经异步事件桥，版本落库可能晚于状态落库：再等版本数稳定
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if n := countSnapshots(t, svc.Snapshots(), "execution", execID); n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	snaps := svc.Snapshots()
	if n := countSnapshots(t, snaps, "execution", execID); n < 2 {
		t.Fatalf("run+finish should leave >= 2 versions, got %d", n)
	}
	rev1, err := snaps.Get("execution", execID, 1)
	if err != nil {
		t.Fatal(err)
	}
	if rev1.Source != "run" {
		t.Fatalf("rev1 source = %s, want run", rev1.Source)
	}
	rev2, err := snaps.Get("execution", execID, 2)
	if err != nil {
		t.Fatal(err)
	}
	if rev2.Source != "finish" {
		t.Fatalf("rev2 source = %s, want finish", rev2.Source)
	}
	// 快照内容为剥离 runtime 段后的形态
	if strings.Contains(rev2.YAMLContent, "runtime:") {
		t.Fatal("execution snapshot should be runtime-stripped")
	}
}

// ⑪ E3 埋点：UpdateExecutionSnapshot 改图后追加 source=edit 版本，
// 且快照内容包含新节点（与 runtime_yaml 一致）
func TestExecutionSnapshotEmbedPoints_UpdateGraph(t *testing.T) {
	svc, snaps, execID := seedRestoreExec(t)
	// 先清掉 seed 时的两版，从干净基线断言
	if _, err := svc.db.Exec(`DELETE FROM workflow_yaml_snapshots WHERE object_type='execution' AND object_id=?`, execID); err != nil {
		t.Fatal(err)
	}

	// 在 A→B→C 链尾追加未执行节点 D（UpdateConfig 允许追加未运行节点）。
	// A/B/C 定义必须与当前一致（已执行节点不可改），仅追加 D。
	// 在原始（2 空格）形态上改完，再按生产口径注入+剥离（引擎编辑链路同理）
	base := strings.ReplaceAll(strings.ReplaceAll(
		resetSvcSnapshot(map[string]string{"A": "SUCCESS", "B": "SUCCESS", "C": "SUCCESS"}),
		"echo B", "echo B2"), "echo C", "echo C2")
	raw := strings.Replace(base, "    C --> [*]", "    C --> D\n    D --> [*]", 1)
	raw += "  D:\n    id: D\n    name: D\n    executor: local\n    image: \"\"\n    steps:\n      - name: step1\n        run: echo D\n"
	injected, err := runtime.InjectRuntimeContext(raw, execID)
	if err != nil {
		t.Fatal(err)
	}
	extended := runtime.StripRuntimeSections(injected)
	if err := svc.UpdateExecutionSnapshot(execID, extended); err != nil {
		t.Fatalf("UpdateExecutionSnapshot: %v", err)
	}

	if n := countSnapshots(t, snaps, "execution", execID); n != 1 {
		t.Fatalf("graph update should record exactly 1 version, got %d", n)
	}
	latest, err := snaps.Latest("execution", execID)
	if err != nil {
		t.Fatal(err)
	}
	if latest.Source != "edit" {
		t.Fatalf("source = %s, want edit", latest.Source)
	}
	if !strings.Contains(latest.YAMLContent, "run: echo D") {
		t.Fatal("snapshot should contain the appended node D")
	}
	// runtime_yaml 与快照内容一致（剥离后）
	var rtYAML string
	if err := svc.db.Get(&rtYAML, `SELECT runtime_yaml FROM executions WHERE id = ?`, execID); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rtYAML, "echo D") {
		t.Fatal("runtime_yaml should contain node D")
	}
}
