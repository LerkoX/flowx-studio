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
	"github.com/LerkoX/flowx-studio/internal/service"
	"github.com/gin-gonic/gin"
)

// 节点列表默认不回传 code（931KB 单页的主要来源），?include_code=1 可拿回。
func TestNodeListPrunesCodeByDefault(t *testing.T) {
	database, err := db.New(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	svc := service.NewNodeService(database, event.NewBus())
	code := strings.Repeat("print('hello')\n", 2000) // ~30KB
	if _, err := svc.Create(&model.Node{
		Name: "big-node", NodeType: "code", Language: "python", Code: code, Entry: "main.py",
	}); err != nil {
		t.Fatalf("failed to create node: %v", err)
	}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	NewNodeHandler(svc).RegisterRoutes(r.Group("/api/v1"))

	fetch := func(query string) []model.Node {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/nodes"+query, nil)
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: expected 200, got %d: %s", query, w.Code, w.Body.String())
		}
		var resp struct {
			Data struct {
				Items []model.Node `json:"items"`
				Total int          `json:"total"`
			} `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s: invalid json: %v", query, err)
		}
		if resp.Data.Total != 1 || len(resp.Data.Items) != 1 {
			t.Fatalf("%s: unexpected payload: %s", query, w.Body.String())
		}
		return resp.Data.Items
	}

	if items := fetch(""); items[0].Code != "" {
		t.Fatalf("默认列表不应带 code（%d 字节）", len(items[0].Code))
	}
	if items := fetch("?include_code=1"); items[0].Code != code {
		t.Fatalf("include_code=1 应返回完整 code（got %d 字节）", len(items[0].Code))
	}
	if items := fetch("?include_code=true"); items[0].Code != code {
		t.Fatalf("include_code=true 应返回完整 code（got %d 字节）", len(items[0].Code))
	}
}
