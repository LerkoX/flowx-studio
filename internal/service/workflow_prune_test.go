package service

import (
	"path/filepath"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
)

// TestPruneRemovedNodeRecords 验证快照删除节点时清理 execution_nodes 残留：
// 快照有 A/B 两节点，DB 记录含 A/B/H3TrLoad（已删残留）→ prune 后只剩 A/B。
func TestPruneRemovedNodeRecords(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	// 建最小表结构（与真实 schema 一致的关键字段）
	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS workflows (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		yaml_config TEXT NOT NULL,
		status TEXT DEFAULT 'draft'
	)`); err != nil {
		t.Fatalf("create workflows: %v", err)
	}
	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS executions (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		workflow_id INTEGER NOT NULL,
		status TEXT DEFAULT 'pending',
		FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
	)`); err != nil {
		t.Fatalf("create executions: %v", err)
	}
	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS execution_nodes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		execution_id INTEGER,
		node_id TEXT,
		status TEXT
	)`); err != nil {
		t.Fatalf("create execution_nodes: %v", err)
	}

	// 插入工作流与执行
	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config, status) VALUES (1, 't', 'Name: t', 'draft')`); err != nil {
		t.Fatalf("insert workflow: %v", err)
	}
	if _, err := database.Exec(`INSERT INTO executions (id, workflow_id, status) VALUES (2228, 1, 'failed')`); err != nil {
		t.Fatalf("insert execution: %v", err)
	}

	// 插入节点记录：A/B 是快照节点，H3TrLoad/H3TeLoad 是快照已删的残留
	for _, rec := range []struct{ nodeID, status string }{
		{"GenA", "success"}, {"GenB", "success"},
		{"H3TrLoad", "failed"}, {"H3TeLoad", "failed"},
	} {
		if _, err := database.Exec(
			`INSERT INTO execution_nodes (execution_id, node_id, status) VALUES (2228, ?, ?)`,
			rec.nodeID, rec.status); err != nil {
			t.Fatalf("insert node %s: %v", rec.nodeID, err)
		}
	}

	svc := &WorkflowService{db: database}
	snapshot := `Name: test
Graph: |
  flowchart LR
    GenA --> GenB
Nodes:
  GenA:
    config:
      nodeRef: x@1.0.0
  GenB:
    config:
      nodeRef: x@1.0.0
`
	svc.pruneRemovedNodeRecords(2228, snapshot)

	// 校验：只剩 A/B，H3 残留已清
	var remaining []string
	if err := database.Select(&remaining,
		`SELECT node_id FROM execution_nodes WHERE execution_id = 2228`); err != nil {
		t.Fatalf("select remaining: %v", err)
	}
	if len(remaining) != 2 {
		t.Fatalf("expected 2 remaining, got %d: %v", len(remaining), remaining)
	}
	set := map[string]bool{}
	for _, id := range remaining {
		set[id] = true
	}
	if !set["GenA"] || !set["GenB"] {
		t.Fatalf("expected GenA/GenB kept, got %v", remaining)
	}
	if set["H3TrLoad"] || set["H3TeLoad"] {
		t.Fatalf("expected H3 records pruned, got %v", remaining)
	}
}

// TestPruneRemovedNodeRecords_NoOrphan 无残留时不动 DB。
func TestPruneRemovedNodeRecords_NoOrphan(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS workflows (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		yaml_config TEXT NOT NULL,
		status TEXT DEFAULT 'draft'
	)`); err != nil {
		t.Fatalf("create workflows: %v", err)
	}
	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS executions (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		workflow_id INTEGER NOT NULL,
		status TEXT DEFAULT 'pending',
		FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
	)`); err != nil {
		t.Fatalf("create executions: %v", err)
	}
	if _, err := database.Exec(`CREATE TABLE IF NOT EXISTS execution_nodes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		execution_id INTEGER,
		node_id TEXT,
		status TEXT
	)`); err != nil {
		t.Fatalf("create table: %v", err)
	}
	if _, err := database.Exec(`INSERT INTO workflows (id, name, yaml_config, status) VALUES (1, 't', 'Name: t', 'draft')`); err != nil {
		t.Fatalf("insert workflow: %v", err)
	}
	if _, err := database.Exec(`INSERT INTO executions (id, workflow_id, status) VALUES (1, 1, 'success')`); err != nil {
		t.Fatalf("insert execution: %v", err)
	}
	if _, err := database.Exec(
		`INSERT INTO execution_nodes (execution_id, node_id, status) VALUES (1, 'A', 'success')`); err != nil {
		t.Fatalf("insert: %v", err)
	}

	svc := &WorkflowService{db: database}
	snapshot := `Name: test
Nodes:
  A:
    config:
      nodeRef: x@1.0.0
`
	svc.pruneRemovedNodeRecords(1, snapshot)

	var count int
	if err := database.Get(&count,
		`SELECT COUNT(*) FROM execution_nodes WHERE execution_id = 1`); err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected 1 record kept, got %d", count)
	}
}
