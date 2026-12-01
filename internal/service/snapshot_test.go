package service

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"github.com/jmoiron/sqlx"
)

// SnapshotService 单元测试：版本递增、sha256 去重、剪枝到 100 版、
// 列表/详情/diff 语义与 Prune 运维口。

func newSnapshotSvc(t *testing.T) (*SnapshotService, *db.DB) {
	t.Helper()
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })
	return NewSnapshotService(database), database
}

// countSnapshots 查对象当前版本数
func countSnapshots(t *testing.T, s *SnapshotService, objectType string, objectID int64) int {
	t.Helper()
	var n int
	if err := s.db.Get(&n,
		"SELECT COUNT(*) FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ?",
		objectType, objectID); err != nil {
		t.Fatal(err)
	}
	return n
}

// ① 版本递增：连续写入不同内容 revision 1..N
func TestSnapshotRecord_VersionIncrement(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	for i := 1; i <= 3; i++ {
		inserted, err := s.Record(nil, "workflow", 1, fmt.Sprintf("Name: v%d\n", i), "edit", "")
		if err != nil {
			t.Fatalf("record %d: %v", i, err)
		}
		if !inserted {
			t.Fatalf("record %d should insert", i)
		}
	}
	snap, err := s.Latest("workflow", 1)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if snap.Revision != 3 || snap.Source != "edit" {
		t.Fatalf("latest revision = %d source = %s, want 3/edit", snap.Revision, snap.Source)
	}
	// 首版 source=create
	first, err := s.Get("workflow", 1, 1)
	if err != nil {
		t.Fatalf("get rev1: %v", err)
	}
	if first.YAMLContent != "Name: v1\n" {
		t.Fatalf("rev1 content = %q", first.YAMLContent)
	}
}

// ② sha256 去重：同内容连写只产生一版
func TestSnapshotRecord_Dedup(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	yaml1 := "Name: same\nGraph: |\n  stateDiagram-v2\nNodes:\n"
	if inserted, err := s.Record(nil, "workflow", 7, yaml1, "create", ""); err != nil || !inserted {
		t.Fatalf("first insert: inserted=%v err=%v", inserted, err)
	}
	inserted, err := s.Record(nil, "workflow", 7, yaml1, "edit", "")
	if err != nil {
		t.Fatalf("dup record: %v", err)
	}
	if inserted {
		t.Fatal("same content should be deduped")
	}
	// 内容不同但仅 runtime 段差异的场景由调用方 strip 保证（这里验证原始去重口径）
	if inserted, err := s.Record(nil, "workflow", 7, yaml1+"\n", "edit", ""); err != nil || !inserted {
		t.Fatalf("changed content should insert: inserted=%v err=%v", inserted, err)
	}
	if n := countSnapshots(t, s, "workflow", 7); n != 2 {
		t.Fatalf("snapshot count = %d, want 2", n)
	}
}

// ③ 剪枝：写入 110 版 → 只保留最近 100 版、revision 留空洞、最新版保留
func TestSnapshotRecord_PruneTo100(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	for i := 1; i <= 110; i++ {
		if _, err := s.Record(nil, "workflow", 9, fmt.Sprintf("Name: r%d\n", i), "edit", ""); err != nil {
			t.Fatalf("record %d: %v", i, err)
		}
	}
	if n := countSnapshots(t, s, "workflow", 9); n != 100 {
		t.Fatalf("snapshot count = %d, want 100", n)
	}
	latest, err := s.Latest("workflow", 9)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if latest.Revision != 110 {
		t.Fatalf("latest revision = %d, want 110（剪枝只删最早，不影响递增）", latest.Revision)
	}
	oldest, err := s.Get("workflow", 9, 11) // 1..10 被剪掉，11 是最早的幸存者
	if err != nil {
		t.Fatalf("rev 11 should survive: %v", err)
	}
	if oldest.YAMLContent != "Name: r11\n" {
		t.Fatalf("oldest survivor content = %q", oldest.YAMLContent)
	}
	if _, err := s.Get("workflow", 9, 10); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("rev 10 should be pruned, got %v", err)
	}
}

// ④ Prune 运维口：手动收缩到 keep 版
func TestSnapshotPrune_Manual(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	for i := 1; i <= 10; i++ {
		_, _ = s.Record(nil, "execution", 3, fmt.Sprintf("rev-%d", i), "run", "")
	}
	deleted, err := s.Prune("execution", 3, 4)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if deleted != 6 {
		t.Fatalf("deleted = %d, want 6", deleted)
	}
	if n := countSnapshots(t, s, "execution", 3); n != 4 {
		t.Fatalf("count = %d, want 4", n)
	}
	if _, err := s.Prune("execution", 3, 0); err == nil {
		t.Fatal("keep < 1 should be rejected")
	}
}

// ⑤ List：新→旧排序、with_stat 与前一版 diff、对象内最早版无 diffStat
func TestSnapshotList_WithStat(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	contents := []string{"a: 1\n", "a: 1\nb: 2\n", "a: 9\nb: 2\nc: 3\n"}
	for i, c := range contents {
		src := "create"
		if i > 0 {
			src = "edit"
		}
		if _, err := s.Record(nil, "workflow", 5, c, src, ""); err != nil {
			t.Fatal(err)
		}
	}
	resp, err := s.List("workflow", 5, 1, 50, true)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if resp.Total != 3 {
		t.Fatalf("total = %d, want 3", resp.Total)
	}
	items := resp.Items.([]SnapshotListItem)
	// 新→旧
	if items[0].Revision != 3 || items[2].Revision != 1 {
		t.Fatalf("order wrong: %d %d %d", items[0].Revision, items[1].Revision, items[2].Revision)
	}
	// rev3 vs rev2：+c: 3，a 1→9 = +1/-1
	if items[0].DiffStat == nil || items[0].DiffStat.Added != 2 || items[0].DiffStat.Removed != 1 {
		t.Fatalf("rev3 stat = %+v, want +2/-1", items[0].DiffStat)
	}
	// 最早版无 diffStat
	if items[2].DiffStat != nil {
		t.Fatalf("oldest item should have nil diffStat, got %+v", items[2].DiffStat)
	}
	// withStat=false 时不带统计
	resp2, _ := s.List("workflow", 5, 1, 50, false)
	items2 := resp2.Items.([]SnapshotListItem)
	if items2[0].DiffStat != nil {
		t.Fatal("with_stat=false should omit diffStat")
	}
}

// ⑥ Diff 语义：rev vs rev / to=0 vs 当前活内容 / from=0 前一版 / 截断
func TestSnapshotDiff_Semantics(t *testing.T) {
	s, database := newSnapshotSvc(t)
	// 种一条 workflow 作为"当前活内容"
	if _, err := database.Exec(
		"INSERT INTO workflows (id, name, yaml_config) VALUES (11, 'wf', 'a: 2\nb: 2\n')"); err != nil {
		t.Fatal(err)
	}
	_, _ = s.Record(nil, "workflow", 11, "a: 1\n", "create", "")
	_, _ = s.Record(nil, "workflow", 11, "a: 1\nb: 2\n", "edit", "")

	// rev1 vs rev2
	res, err := s.Diff("workflow", 11, 0, 2, 3)
	if err != nil {
		t.Fatalf("diff: %v", err)
	}
	if res.FromRevision != 1 || res.ToRevision != 2 {
		t.Fatalf("from/to = %d/%d, want 1/2", res.FromRevision, res.ToRevision)
	}
	if res.DiffStat.Added != 1 || res.DiffStat.Removed != 0 {
		t.Fatalf("stat = %+v", res.DiffStat)
	}
	if !strings.Contains(res.Diff, "+b: 2") || !strings.HasPrefix(res.Diff, "--- rev 1\n+++ rev 2") {
		t.Fatalf("diff text wrong:\n%s", res.Diff)
	}

	// to=0：与当前活内容比（当前 = a:2/b:2）
	res, err = s.Diff("workflow", 11, 0, 0, 3)
	if err != nil {
		t.Fatalf("diff vs current: %v", err)
	}
	if res.ToRevision != 0 || res.FromRevision != 2 {
		t.Fatalf("vs current: from/to = %d/%d, want 2/0", res.FromRevision, res.ToRevision)
	}
	if !strings.Contains(res.Diff, "-a: 1") || !strings.Contains(res.Diff, "+a: 2") {
		t.Fatalf("vs current diff wrong:\n%s", res.Diff)
	}

	// 不存在 → ErrSnapshotNotFound
	if _, err := s.Diff("workflow", 11, 0, 99, 3); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("missing revision should 404, got %v", err)
	}
	// 无快照对象
	if _, err := s.Diff("workflow", 999, 0, 0, 3); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("object without snapshots should 404, got %v", err)
	}

	// execution 侧 to=0：与 runtime_yaml 剥离后比较
	// execution 侧 to=0：与 runtime_yaml 剥离后比较。
	// 生产口径：execution 快照入库前必经 StripRuntimeSections（埋点统一走它），
	// 测试同样以剥离后内容入库，与 liveContent 的剥离结果可比
	_, err = database.Exec(
		"INSERT INTO executions (id, workflow_id, status, runtime_yaml) VALUES (21, 11, 'success', ?)",
		"Name: e\nNodes:\n  A:\n    name: a\n    runtime:\n      status: SUCCESS\n")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = s.Record(nil, "execution", 21,
		runtime.StripRuntimeSections("Name: e\nNodes:\n  A:\n    name: a\n    runtime:\n      status: SUCCESS\n"), "run", "")
	res, err = s.Diff("execution", 21, 0, 0, 3)
	if err != nil {
		t.Fatalf("execution diff vs current: %v", err)
	}
	if res.Diff != "" || res.DiffStat.Added != 0 {
		// 剥离 runtime 后与快照同内容（yaml marshal 键序一致）
		t.Fatalf("execution diff vs current should be empty (runtime stripped), got:\n%s", res.Diff)
	}
}

// ⑦ 事务内 Record：tx 回滚则快照一并回滚
func TestSnapshotRecord_TxAtomic(t *testing.T) {
	s, database := newSnapshotSvc(t)
	if _, err := database.Exec("INSERT INTO workflows (id, name, yaml_config) VALUES (1, 'wf', 'x')"); err != nil {
		t.Fatal(err)
	}
	tx, err := database.Beginx()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec("UPDATE workflows SET yaml_config = 'y' WHERE id = 1"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Record(tx, "workflow", 1, "y", "edit", ""); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if n := countSnapshots(t, s, "workflow", 1); n != 0 {
		t.Fatalf("rolled-back tx must not leave snapshots, got %d", n)
	}

	// 提交路径：同事务快照可见（去重判断读到未提交写入）
	tx2, _ := database.Beginx()
	_, _ = tx2.Exec("UPDATE workflows SET yaml_config = 'z' WHERE id = 1")
	inserted, err := s.Record(tx2, "workflow", 1, "z", "edit", "")
	if err != nil || !inserted {
		t.Fatalf("tx record: inserted=%v err=%v", inserted, err)
	}
	// 同一事务内再记同内容 → 去重命中（能读到本事务的插入）
	inserted, err = s.Record(tx2, "workflow", 1, "z", "edit", "")
	if err != nil {
		t.Fatal(err)
	}
	if inserted {
		t.Fatal("same-content record inside the same tx should dedup")
	}
	if err := tx2.Commit(); err != nil {
		t.Fatal(err)
	}
	var cfg string
	if err := database.Get(&cfg, "SELECT yaml_config FROM workflows WHERE id = 1"); err != nil {
		t.Fatal(err)
	}
	if cfg != "z" {
		t.Fatalf("yaml = %q", cfg)
	}
}

// ⑧ Record 非法 objectType 拒绝
func TestSnapshotRecord_InvalidObjectType(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	if _, err := s.Record(nil, "node", 1, "x", "edit", ""); err == nil {
		t.Fatal("invalid object type should be rejected")
	}
}

// ⑨ Record 可接 *sqlx.Tx nil 之外的调用形态编译期验证 + Get/Latest 404
func TestSnapshotGet_NotFound(t *testing.T) {
	s, _ := newSnapshotSvc(t)
	var tx *sqlx.Tx // 显式 nil
	if inserted, err := s.Record(tx, "workflow", 42, "c", "create", ""); err != nil || !inserted {
		t.Fatalf("nil tx record: %v %v", inserted, err)
	}
	if _, err := s.Get("workflow", 42, 9); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("missing revision: %v", err)
	}
	if _, err := s.Latest("workflow", 43); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("object without snapshots: %v", err)
	}
}
