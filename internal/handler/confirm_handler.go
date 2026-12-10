package handler

// human-confirm 信箱桥端点（2026-12-10）：widget（浏览器）写不了 Studio 宿主机
// 的本地决策文件，经这两个端点读确认状态/提交决策。协议见 service/confirm.go。
//   GET  /executions/:id/nodes/:nodeId/confirm   读确认状态（title/message/pending/decision）
//   POST /executions/:id/nodes/:nodeId/confirm   提交决策 {"decision":"approved"|"rejected","comment":"..."}

import (
	"io"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"
)

// GetConfirmNode 读确认状态
func (h *WorkflowHandler) GetConfirmNode(c *gin.Context) {
	execID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	state, err := h.service.GetConfirm(execID, c.Param("nodeId"))
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}
	Success(c, state)
}

// SubmitConfirmNode 提交决策（widget 按钮 / 通用前端入口）
func (h *WorkflowHandler) SubmitConfirmNode(c *gin.Context) {
	execID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	var req struct {
		Decision string `json:"decision"`
		Comment  string `json:"comment"`
	}
	if c.Request.Body != nil {
		b, _ := io.ReadAll(io.LimitReader(c.Request.Body, 64<<10))
		if len(b) > 0 && c.ShouldBindJSON(&req) != nil {
			Error(c, http.StatusBadRequest, "invalid body")
			return
		}
	}
	res, err := h.service.SubmitConfirm(execID, c.Param("nodeId"), req.Decision, req.Comment)
	if err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}
	Success(c, res)
}
