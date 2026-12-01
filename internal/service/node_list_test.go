package service

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
)

func TestNodeServiceList(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	database, err := db.New(dbPath)
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	defer database.Close()

	bus := event.NewBus()
	nodeSvc := NewNodeService(database, bus)

	_, err = nodeSvc.Create(&model.Node{
		Name:     "test-node",
		NodeType: "code",
		Language: "python",
		Code:     "print('hello')",
		Entry:    "main.py",
		Parameters: []model.NodeParameter{
			{Name: "x", Type: "string", Description: "x", Required: true},
		},
	})
	if err != nil {
		t.Fatalf("failed to create node: %v", err)
	}

	resp, err := nodeSvc.List("", "", "", "", 1, 20)
	if err != nil {
		t.Fatalf("failed to list nodes: %v", err)
	}
	if resp.Total != 1 {
		t.Fatalf("expected total 1, got %d", resp.Total)
	}
	items, ok := resp.Items.([]model.Node)
	if !ok {
		t.Fatalf("expected []model.Node, got %T", resp.Items)
	}
	if len(items) != 1 {
		t.Fatalf("expected 1 item, got %d", len(items))
	}
	if items[0].Name != "test-node" {
		t.Fatalf("expected test-node, got %s", items[0].Name)
	}
}

// 列表列裁剪：code 是最大的单列（几十 KB/条），列表页与画布都不消费它，
// 默认必须裁掉；`?include_code=1` 的逃生口（ListWithCode）要能拿回整份代码。
func TestNodeServiceListOmitsCode(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	database, err := db.New(dbPath)
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	defer database.Close()

	nodeSvc := NewNodeService(database, event.NewBus())

	bigCode := strings.Repeat("# filler line for size\n", 4000) // ~100KB
	created, err := nodeSvc.Create(&model.Node{
		Name:     "heavy-node",
		NodeType: "code",
		Language: "python",
		Code:     bigCode,
		Entry:    "main.py",
	})
	if err != nil {
		t.Fatalf("failed to create node: %v", err)
	}

	resp, err := nodeSvc.List("", "", "", "", 1, 20)
	if err != nil {
		t.Fatalf("failed to list nodes: %v", err)
	}
	items := resp.Items.([]model.Node)
	if len(items) != 1 {
		t.Fatalf("expected 1 item, got %d", len(items))
	}
	if items[0].Code != "" {
		t.Fatalf("列表项不应带 code（%d 字节）", len(items[0].Code))
	}
	// 展示字段不能被裁掉
	if items[0].Name != "heavy-node" || items[0].Language != "python" ||
		items[0].NodeType != "code" || items[0].Entry != "main.py" {
		t.Fatalf("列表项字段异常: %+v", items[0])
	}

	// 逃生口：需要代码的调用方显式要
	full, err := nodeSvc.ListWithCode("", "", "", "", 1, 20)
	if err != nil {
		t.Fatalf("failed to list nodes with code: %v", err)
	}
	fullItems := full.Items.([]model.Node)
	if len(fullItems) != 1 || fullItems[0].Code != bigCode {
		t.Fatalf("ListWithCode 应返回完整代码（got %d 字节）", len(fullItems[0].Code))
	}

	// 详情接口不受裁剪影响（执行链路靠它取代码）
	got, err := nodeSvc.Get(created.ID)
	if err != nil {
		t.Fatalf("failed to get node: %v", err)
	}
	if got.Code != bigCode {
		t.Fatalf("详情接口 code 被裁掉了")
	}
}
