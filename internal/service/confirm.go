package service

// human-confirm 节点的本地信箱桥（2026-12-10）。
//
// 确认状态存 Studio 宿主机文件信箱（~/.flowx-confirm/，协议与 human-confirm
// 节点 main.py 的 box_key() 一致）：待确认单 {exec}_{node}.json（节点写）+
// 决策 {exec}_{node}.decision.json（人写）。本文件只做「文件桥」——widget 跑在
// 浏览器沙箱里写不了本地文件，经这两个端点读状态/写决策；CLI/echo 写文件与
// 按钮是平级决策入口（先到先得）。无独立存储，信箱文件即存储。
//
// 路径由服务端拼（execID/nodeID 来自 URL，key 经白名单 sanitize），不收客户端
// 路径——无穿越面。

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// confirmKeyRe 信箱 key 白名单（与节点 KEY_RE=[^A-Za-z0-9_.-] 同款）
var confirmKeyRe = regexp.MustCompile(`[^A-Za-z0-9_.-]`)

// ConfirmBoxDir 信箱目录：FLOWX_CONFIRM_DIR 覆盖，默认 ~/.flowx-confirm
//（与 human-confirm 节点默认一致；两端同时支持该 env，保证可对称迁移）。
func ConfirmBoxDir() string {
	if d := os.Getenv("FLOWX_CONFIRM_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".flowx-confirm"
	}
	return filepath.Join(home, ".flowx-confirm")
}

// ConfirmKey 信箱 key：{execID}_{nodeID}（sanitize 后）
func ConfirmKey(execID int64, nodeID string) string {
	return confirmKeyRe.ReplaceAllString(
		fmt.Sprintf("%d_%s", execID, nodeID), "_")
}

func confirmReadJSON(path string, into any) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	return json.Unmarshal(b, into) == nil
}

func confirmWriteAtomic(path string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// GetConfirm 读确认状态：待确认单（title/message）+ 决策文件（decision/comment）。
// pending=true 表示有待确认单且尚无决策（widget 显示按钮的依据）。
func (s *WorkflowService) GetConfirm(execID int64, nodeID string) (map[string]any, error) {
	key := ConfirmKey(execID, nodeID)
	box := ConfirmBoxDir()
	var pendingDoc struct {
		Title   string `json:"title"`
		Message string `json:"message"`
	}
	var decidedDoc struct {
		Decision string `json:"decision"`
		Comment  string `json:"comment"`
	}
	hasPending := confirmReadJSON(filepath.Join(box, key+".json"), &pendingDoc)
	hasDecision := confirmReadJSON(filepath.Join(box, key+".decision.json"), &decidedDoc)
	return map[string]any{
		"key":      key,
		"box":      box,
		"title":    pendingDoc.Title,
		"message":  pendingDoc.Message,
		"pending":  hasPending && !hasDecision,
		"decision": decidedDoc.Decision,
		"comment":  decidedDoc.Comment,
	}, nil
}

// SubmitConfirm 写决策文件（原子写；幂等——已有合法决策时先到先得不覆盖）。
func (s *WorkflowService) SubmitConfirm(execID int64, nodeID, decision, comment string) (map[string]any, error) {
	if decision != "approved" && decision != "rejected" {
		return nil, errors.New("decision 必须是 approved 或 rejected")
	}
	key := ConfirmKey(execID, nodeID)
	path := filepath.Join(ConfirmBoxDir(), key+".decision.json")
	if existing := map[string]any{}; confirmReadJSON(path, &existing) &&
		existing["decision"] != nil {
		return map[string]any{
			"ok":       true,
			"existing": true,
			"decision": existing["decision"],
			"comment":  existing["comment"],
		}, nil
	}
	if err := confirmWriteAtomic(path, map[string]any{
		"decision": decision,
		"comment":  comment,
		"decided":  time.Now().Unix(),
	}); err != nil {
		return nil, fmt.Errorf("写决策文件失败: %w", err)
	}
	return map[string]any{
		"ok":       true,
		"existing": false,
		"decision": decision,
		"comment":  comment,
	}, nil
}
