package service

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestConfirmKey_Sanitize(t *testing.T) {
	if got := ConfirmKey(2308, "HumanGate"); got != "2308_HumanGate" {
		t.Fatalf("ConfirmKey = %q, want 2308_HumanGate", got)
	}
	// 非白名单字符替换为下划线（与节点 box_key 同口径）
	if got := ConfirmKey(1, "节点/..x"); got != "1____..x" {
		t.Fatalf("ConfirmKey sanitize = %q", got)
	}
}

func TestConfirm_BoxDirEnv(t *testing.T) {
	t.Setenv("FLOWX_CONFIRM_DIR", "/tmp/box-x")
	if ConfirmBoxDir() != "/tmp/box-x" {
		t.Fatalf("env override failed: %q", ConfirmBoxDir())
	}
	os.Unsetenv("FLOWX_CONFIRM_DIR")
	d := ConfirmBoxDir()
	if d == "" || filepath.Base(d) != ".flowx-confirm" {
		t.Fatalf("default dir unexpected: %q", d)
	}
}

func TestConfirm_SubmitAndState(t *testing.T) {
	box := t.TempDir()
	t.Setenv("FLOWX_CONFIRM_DIR", box)
	s := &WorkflowService{}

	// 无待确认单：pending=false、无决策
	st, err := s.GetConfirm(1, "Node")
	if err != nil || st["pending"].(bool) || st["decision"] != "" {
		t.Fatalf("empty state: %+v err=%v", st, err)
	}

	// 节点写待确认单（模拟）
	os.WriteFile(filepath.Join(box, "1_Node.json"),
		[]byte(`{"key":"1_Node","title":"画质验收","message":"第3镜","status":"pending"}`), 0o644)

	st, _ = s.GetConfirm(1, "Node")
	if st["pending"].(bool) != true || st["title"] != "画质验收" || st["message"] != "第3镜" {
		t.Fatalf("pending state: %+v", st)
	}

	// 提交决策（原子写落盘）
	res, err := s.SubmitConfirm(1, "Node", "approved", "OK")
	if err != nil || res["ok"].(bool) == false || res["existing"].(bool) == true {
		t.Fatalf("submit: %+v err=%v", res, err)
	}
	b, _ := os.ReadFile(filepath.Join(box, "1_Node.decision.json"))
	var doc map[string]any
	json.Unmarshal(b, &doc)
	if doc["decision"] != "approved" || doc["comment"] != "OK" {
		t.Fatalf("decision file: %s", b)
	}

	// 幂等：先到先得，不覆盖
	res2, _ := s.SubmitConfirm(1, "Node", "rejected", "改主意")
	if res2["existing"].(bool) != true || res2["decision"] != "approved" {
		t.Fatalf("idempotent: %+v", res2)
	}

	// 决策后 pending=false
	st, _ = s.GetConfirm(1, "Node")
	if st["pending"].(bool) != false || st["decision"] != "approved" {
		t.Fatalf("decided state: %+v", st)
	}

	// 非法决策值
	if _, err := s.SubmitConfirm(1, "Node", "hmm", ""); err == nil {
		t.Fatal("bad decision should error")
	}

	// tmp 原子写不残留
	entries, _ := os.ReadDir(box)
	for _, e := range entries {
		if filepath.Ext(e.Name()) != ".json" {
			t.Fatalf("stray file: %s", e.Name())
		}
	}
}
