package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/service"
	"github.com/gin-gonic/gin"
)

// WorkflowHandler 工作流处理器
type WorkflowHandler struct {
	service *service.WorkflowService
}

// NewWorkflowHandler 创建工作流处理器
func NewWorkflowHandler(svc *service.WorkflowService) *WorkflowHandler {
	return &WorkflowHandler{service: svc}
}

// RegisterRoutes 注册路由
func (h *WorkflowHandler) RegisterRoutes(r *gin.RouterGroup) {
	workflows := r.Group("/workflows")
	{
		workflows.GET("", h.List)
		workflows.POST("", h.Create)
		workflows.GET("/:id", h.Get)
		workflows.PUT("/:id", h.Update)
		workflows.DELETE("/:id", h.Delete)
		workflows.POST("/:id/pin", h.SetPinned)
		workflows.GET("/:id/executors", h.GetWorkflowExecutors)
		workflows.POST("/:id/run", h.Run)
		workflows.POST("/:id/mock", h.MockRun)

		// YAML 快照版本链：列表 / 详情 / diff / 撤回（append-only，
		// 撤回 = 追加一条 source=restore 的新版本）
		workflows.GET("/:id/snapshots", h.ListWorkflowSnapshots)
		workflows.GET("/:id/snapshots/:revision", h.GetWorkflowSnapshot)
		workflows.GET("/:id/snapshots/:revision/diff", h.GetWorkflowSnapshotDiff)
		workflows.POST("/:id/snapshots/:revision/restore", h.RestoreWorkflowSnapshot)
	}

	executions := r.Group("/executions")
	{
		executions.GET("", h.ListExecutions)
		executions.GET("/:id", h.GetExecution)
		executions.GET("/:id/stream", h.StreamExecution)
		executions.GET("/:id/logs", h.GetExecutionLogs)
		executions.GET("/:id/logs/export", h.ExportExecutionLogs)
		executions.GET("/:id/nodes", h.GetExecutionNodes)
		executions.GET("/:id/yaml", h.GetExecutionYAML)
		executions.POST("/:id/continue", h.ContinueExecution)
		executions.POST("/:id/reset-from-node", h.ResetExecutionFromNode)
		executions.GET("/:id/nodes/:nodeId/confirm", h.GetConfirmNode)
		executions.POST("/:id/nodes/:nodeId/confirm", h.SubmitConfirmNode)
		executions.POST("/:id/pause", h.PauseExecution)
		executions.POST("/:id/resume", h.ResumeExecution)
		executions.POST("/:id/cancel", h.CancelExecution)
		// 执行媒体产物清单（媒体通道统一化）：刷新/回放时前端据它恢复各节点预览；
		// 数据来自媒体缓存目录的事实（不落库），与节点执行记录无关
		executions.GET("/:id/media", h.GetExecutionMedia)
		// 节点级通用服务代理：widget 运行期调用其第三方服务（取资源/发动作），
		// base 由服务端按节点执行记录解析（防 SSRF），path/method/body 由 widget 自持
		executions.Any("/:id/nodes/:nodeId/service-proxy", h.NodeServiceProxy)

		// 运行时快照版本链：同构于 workflow 侧；restore 为两步法
		// （写回目标版本 + 受影响节点及其下游 ResetFromNode，running 拒绝 409）
		executions.GET("/:id/snapshots", h.ListExecutionSnapshots)
		executions.GET("/:id/snapshots/:revision", h.GetExecutionSnapshot)
		executions.GET("/:id/snapshots/:revision/diff", h.GetExecutionSnapshotDiff)
		executions.POST("/:id/snapshots/:revision/restore", h.RestoreExecutionSnapshot)
	}

	// 设计期通用服务代理：base 由调用方显式给定（需 Studio 认证）
	r.POST("/service-proxy", h.ServiceProxy)
}

// List 获取工作流列表
func (h *WorkflowHandler) List(c *gin.Context) {
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "20"))

	filter := service.ListFilter{
		Status:     c.Query("status"),
		Search:     c.Query("search"),
		Node:       c.Query("node"),
		ExecStatus: c.Query("exec_status"),
	}
	resp, err := h.service.List(filter, page, pageSize)
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, resp)
}

// Get 获取工作流详情
func (h *WorkflowHandler) Get(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}

	wf, err := h.service.Get(id)
	if err != nil {
		if err.Error() == "workflow not found" {
			Error(c, http.StatusNotFound, err.Error())
			return
		}
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, wf)
}

// Create 创建工作流
func (h *WorkflowHandler) Create(c *gin.Context) {
	var req model.Workflow
	if !BindJSON(c, &req) {
		return
	}

	if req.Name == "" || req.YAMLConfig == "" {
		Error(c, http.StatusBadRequest, "name and yaml_config are required")
		return
	}

	wf, err := h.service.Create(&req)
	if err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, wf)
}

// Update 更新工作流
func (h *WorkflowHandler) Update(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}

	var req model.Workflow
	if !BindJSON(c, &req) {
		return
	}

	if err := h.service.Update(id, &req); err != nil {
		if errors.Is(err, service.ErrWorkflowConflict) {
			Error(c, http.StatusConflict, err.Error())
			return
		}
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"id": id})
}

// Delete 删除工作流
func (h *WorkflowHandler) Delete(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}

	if err := h.service.Delete(id); err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, gin.H{"message": "workflow deleted"})
}

// SetPinned 置顶/取消置顶（POST /workflows/:id/pin，body {"pinned": true|false}）。
// 独立于 Update：置顶不是内容变更，不触发 yamlConfig 乐观锁校验。
func (h *WorkflowHandler) SetPinned(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	var req struct {
		Pinned bool `json:"pinned"`
	}
	if !BindJSON(c, &req) {
		return
	}
	wf, err := h.service.SetPinned(id, req.Pinned)
	if err != nil {
		if strings.Contains(err.Error(), "not found") {
			Error(c, http.StatusNotFound, err.Error())
			return
		}
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}
	Success(c, gin.H{"id": id, "pinned": wf.Pinned, "pinnedAt": wf.PinnedAt})
}

// Run 执行工作流
func (h *WorkflowHandler) Run(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}

	execID, streamURL, err := h.service.Run(id, nil, false)
	if err != nil {
		if err.Error() == "workflow not found" {
			Error(c, http.StatusNotFound, err.Error())
			return
		}
		if errors.Is(err, service.ErrTooManyConcurrentExecutions) {
			Error(c, http.StatusConflict, err.Error())
			return
		}
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{
		"executionId": execID,
		"status":      "running",
		"streamUrl":   streamURL,
	})
}

// MockRun 工作流 Mock 执行（校验 + nodeRef 展开，不真实运行）
func (h *WorkflowHandler) MockRun(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}

	result, err := h.service.MockRun(id)
	if err != nil {
		if err.Error() == "workflow not found" {
			Error(c, http.StatusNotFound, err.Error())
			return
		}
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, result)
}

// ListExecutions 获取执行历史
func (h *WorkflowHandler) ListExecutions(c *gin.Context) {
	workflowID, _ := strconv.ParseInt(c.Query("workflow_id"), 10, 64)
	status := c.Query("status")
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "20"))

	resp, err := h.service.ListExecutions(workflowID, status, page, pageSize)
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, resp)
}

// GetExecution 获取执行详情
func (h *WorkflowHandler) GetExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	exec, err := h.service.GetExecution(id)
	if err != nil {
		if err.Error() == "execution not found" {
			Error(c, http.StatusNotFound, err.Error())
			return
		}
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, exec)
}

// ContinueExecution 继续运行已结束的执行实例
// POST /executions/:id/continue，body 可选 {"yaml": "...", "run": true}：
// 提供 yaml 时先更新执行实例的图（追加/修改未运行节点），随后增量续跑；
// run=false 时仅更新快照不运行（此时必须提供 yaml），之后可再调本接口续跑。
func (h *WorkflowHandler) ContinueExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	var req struct {
		YAML string `json:"yaml"`
		Run  *bool  `json:"run"`
	}
	if c.Request.Body != nil {
		_ = c.ShouldBindJSON(&req) // 空 body 视为不提供 yaml
	}

	if req.Run != nil && !*req.Run {
		if err := h.service.UpdateExecutionSnapshot(id, req.YAML); err != nil {
			Error(c, http.StatusBadRequest, err.Error())
			return
		}
		Success(c, gin.H{"executionId": id, "updated": true})
		return
	}

	if err := h.service.ContinueExecution(id, req.YAML); err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"executionId": id, "status": "running"})
}

// ResetExecutionFromNode 把指定节点及其全部下游重置为未执行态（不运行）。
// POST /executions/:id/reset-from-node，body {"node_id": "B"} 或 {"node_ids": ["A","B"]}；
// 之后调 /continue（可带修改后的 yaml）即从该节点开始重跑，上游输出复用。
func (h *WorkflowHandler) ResetExecutionFromNode(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	var req struct {
		NodeID  string   `json:"node_id"`
		NodeIDs []string `json:"node_ids"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		Error(c, http.StatusBadRequest, "node_id or node_ids is required")
		return
	}
	nodeIDs := req.NodeIDs
	if len(nodeIDs) == 0 && req.NodeID != "" {
		nodeIDs = []string{req.NodeID}
	}
	if len(nodeIDs) == 0 {
		Error(c, http.StatusBadRequest, "node_id or node_ids is required")
		return
	}

	reset, err := h.service.ResetExecutionFromNodes(id, nodeIDs)
	if err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"executionId": id, "resetNodes": reset})
}

// PauseExecution 暂停运行中的执行实例（层边界暂停：当前层节点跑完后挂起）
func (h *WorkflowHandler) PauseExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	if err := h.service.PauseExecution(id); err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"executionId": id, "status": "paused"})
}

// ResumeExecution 恢复已暂停的执行实例
func (h *WorkflowHandler) ResumeExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	if err := h.service.ResumeExecution(id); err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"executionId": id, "status": "running"})
}

// CancelExecution 取消执行实例（终止运行中节点，running/paused 均可）
func (h *WorkflowHandler) CancelExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	if err := h.service.CancelExecution(id); err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}

	Success(c, gin.H{"executionId": id, "status": "cancelled"})
}

// GetExecutionMedia 列出某执行已物化的节点媒体产物（刷新/回放恢复预览用）。
// 返回该执行缓存目录的事实清单（含 path，供 /api/v1/media/file?path= 直读）。
// GET /executions/:id/media
func (h *WorkflowHandler) GetExecutionMedia(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	media := h.service.GetExecutionMedia(id)
	if media == nil {
		media = []service.MediaItem{}
	}
	Success(c, gin.H{"media": media})
}

// NodeServiceProxy 节点级通用第三方服务代理（运行期）。
// base/token 由服务端按该节点执行时记录的连接值解析（preview 标记上报或
// params.service_url/service_token 约定），请求方只能指定 path/method/body——
// 不可借此访问任意地址（防 SSRF）。第三方 API 路径语义由节点 widget 自持。
// ANY /executions/:id/nodes/:nodeId/service-proxy?path=/xxx&method=GET
func (h *WorkflowHandler) NodeServiceProxy(c *gin.Context) {
	execID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	nodeID := c.Param("nodeId")
	path := c.Query("path")
	method := strings.ToUpper(c.DefaultQuery("method", c.Request.Method))
	var body []byte
	if c.Request.Body != nil && (method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch) {
		body, _ = io.ReadAll(io.LimitReader(c.Request.Body, 4<<20))
	}
	data, mime, status, err := h.service.NodeServiceProxy(execID, nodeID, method, path, body)
	if err != nil {
		if errors.Is(err, service.ErrNoNodeConnection) {
			Error(c, http.StatusConflict, err.Error())
			return
		}
		if errors.Is(err, service.ErrProxyBadRequest) {
			Error(c, http.StatusBadRequest, err.Error())
			return
		}
		Error(c, http.StatusBadGateway, err.Error())
		return
	}
	if mime != "" {
		c.Header("Content-Type", mime)
	}
	c.Header("Cache-Control", "no-cache")
	c.Data(status, mime, data)
}

// ServiceProxy 设计期通用第三方服务代理：base 由调用方显式给定。
// 供节点 widget 设计期拉取第三方服务的选项/元数据（如清单类下拉数据源）。
// Studio 认证后的开放转发，信任级别同管理端本身；Studio 不假设对端 API 形态。
// POST /service-proxy
// body: {"service_url":"...","service_token":"...","method":"GET","path":"/xxx","body":{...},"timeout_sec":30}
func (h *WorkflowHandler) ServiceProxy(c *gin.Context) {
	var req struct {
		ServiceURL   string          `json:"service_url"`
		ServiceToken string          `json:"service_token"`
		Method       string          `json:"method"`
		Path         string          `json:"path"`
		Body         json.RawMessage `json:"body"`
		TimeoutSec   int             `json:"timeout_sec"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.ServiceURL == "" || req.Path == "" {
		Error(c, http.StatusBadRequest, "service_url and path are required")
		return
	}
	method := strings.ToUpper(req.Method)
	if method == "" {
		method = http.MethodGet
	}
	timeout := time.Duration(req.TimeoutSec) * time.Second
	data, mime, status, err := h.service.ServiceProxy(req.ServiceURL, req.ServiceToken, method, req.Path, req.Body, timeout)
	if err != nil {
		if errors.Is(err, service.ErrProxyBadRequest) {
			Error(c, http.StatusBadRequest, err.Error())
			return
		}
		Error(c, http.StatusBadGateway, err.Error())
		return
	}
	if mime != "" {
		c.Header("Content-Type", mime)
	}
	c.Header("Cache-Control", "no-cache")
	c.Data(status, mime, data)
}

// GetExecutionYAML 获取执行实例的运行时快照 YAML（剥离 runtime 状态段）
// GET /executions/:id/yaml → {"yaml": "...", "hasSnapshot": true}
// 无快照的旧执行返回 hasSnapshot=false，前端回退用流水线模板渲染
func (h *WorkflowHandler) GetExecutionYAML(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	yamlContent, err := h.service.GetExecutionYAML(id)
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, gin.H{"yaml": yamlContent, "hasSnapshot": yamlContent != ""})
}

// GetExecutionLogs 获取执行日志
//
// 分页参数（三选一，优先级 before_id > after_id > offset）：
//   - offset：传统偏移分页（向后兼容，CLI 与旧客户端仍按它翻页）
//   - before_id：只返回 id 更小的日志（「更早一页」），配合 order=desc 向上懒加载
//   - after_id：只返回 id 更大的日志（「更新的那些」），用于 SSE 断线重连补齐缺口
//
// 非法（非数字/负数）的游标参数返回 400，避免静默退回「从头发」导致重复加载。
func (h *WorkflowHandler) GetExecutionLogs(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	beforeID, err := parseLogCursor(c.Query("before_id"))
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid before_id")
		return
	}
	afterID, err := parseLogCursor(c.Query("after_id"))
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid after_id")
		return
	}
	if beforeID > 0 && afterID > 0 {
		Error(c, http.StatusBadRequest, "before_id and after_id are mutually exclusive")
		return
	}

	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "100"))
	offset, _ := strconv.Atoi(c.DefaultQuery("offset", "0"))

	result, err := h.service.GetExecutionLogs(service.ExecutionLogQuery{
		ExecutionID: id,
		NodeID:      c.Query("node_id"),
		Level:       c.Query("level"),
		Search:      c.Query("search"),
		Order:       c.Query("order"),
		Limit:       limit,
		Offset:      offset,
		BeforeID:    beforeID,
		AfterID:     afterID,
	})
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, result)
}

// parseLogCursor 解析日志游标参数：空串/"0" 表示未指定，负数或非数字报错
func parseLogCursor(raw string) (int64, error) {
	if raw == "" {
		return 0, nil
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return 0, fmt.Errorf("invalid cursor: %s", raw)
	}
	return v, nil
}

// GetExecutionNodes 获取执行节点状态
func (h *WorkflowHandler) GetExecutionNodes(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	nodes, err := h.service.GetExecutionNodes(id)
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	Success(c, nodes)
}

// GetWorkflowExecutors 画布节点执行器标签（只读）：
// GET /workflows/:id/executors[?executionId=N]
// 不带 executionId：按当前流水线定义实时解析（与 Run 同链路）；
// 带 executionId：用该执行的运行时快照解析（回放态，不随后续修改漂移）。
func (h *WorkflowHandler) GetWorkflowExecutors(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	var executionID int64
	if raw := c.Query("executionId"); raw != "" {
		executionID, err = strconv.ParseInt(raw, 10, 64)
		if err != nil {
			Error(c, http.StatusBadRequest, "invalid executionId")
			return
		}
	}

	result, err := h.service.ResolveNodeExecutors(id, executionID)
	if err != nil {
		Error(c, http.StatusBadRequest, err.Error())
		return
	}
	Success(c, result)
}

// ExportExecutionLogs 导出执行日志（GET /executions/:id/logs/export?format=json|txt|markdown）
func (h *WorkflowHandler) ExportExecutionLogs(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	format := c.DefaultQuery("format", "json")
	logs, err := h.service.GetAllExecutionLogs(id)
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}

	filename := fmt.Sprintf("execution-%d-logs", id)
	switch format {
	case "json":
		c.Header("Content-Disposition", fmt.Sprintf("attachment; filename=%s.json", filename))
		c.JSON(http.StatusOK, gin.H{"executionId": id, "logs": logs})
	case "txt":
		var sb strings.Builder
		for _, l := range logs {
			sb.WriteString(formatLogLine(l))
		}
		c.Header("Content-Disposition", fmt.Sprintf("attachment; filename=%s.txt", filename))
		c.Data(http.StatusOK, "text/plain; charset=utf-8", []byte(sb.String()))
	case "markdown":
		var sb strings.Builder
		sb.WriteString(fmt.Sprintf("# Execution %d Logs\n\n", id))
		sb.WriteString("| Time | Level | Node | Message |\n|---|---|---|---|\n")
		for _, l := range logs {
			node := ""
			if l.NodeName != nil {
				node = *l.NodeName
			}
			msg := strings.ReplaceAll(l.Message, "|", "\\|")
			sb.WriteString(fmt.Sprintf("| %s | %s | %s | %s |\n",
				l.Timestamp.Format(time.RFC3339), l.Level, node, msg))
		}
		c.Header("Content-Disposition", fmt.Sprintf("attachment; filename=%s.md", filename))
		c.Data(http.StatusOK, "text/markdown; charset=utf-8", []byte(sb.String()))
	default:
		Error(c, http.StatusBadRequest, "format must be json, txt or markdown")
	}
}

// formatLogLine 格式化单行日志（txt 导出用）
func formatLogLine(l model.ExecutionLog) string {
	node := ""
	if l.NodeName != nil {
		node = *l.NodeName
	}
	return fmt.Sprintf("%s [%s] [%s] %s\n", l.Timestamp.Format(time.RFC3339), l.Level, node, l.Message)
}

// StreamExecution SSE 实时日志流
func (h *WorkflowHandler) StreamExecution(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}

	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")

	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		Error(c, http.StatusInternalServerError, "streaming not supported")
		return
	}

	// 订阅全局事件总线，筛选 execution 事件
	events := h.service.SubscribeEvents()
	defer h.service.UnsubscribeEvents(events)

	// 回放内存环形缓冲区中的近期日志（支持断线重连，事件流为 at-least-once，
	// 重连可能收到少量重复日志，前端按 id/时间戳去重即可）
	//
	// after_id：断线重连时客户端带上「已收到的最大日志 id」，只回放缺口，
	// 避免每次重连都把最近 1000 条重复推送（重连风暴下链路带宽的主要浪费）。
	afterID, cursorErr := strconv.ParseInt(c.Query("after_id"), 10, 64)
	if cursorErr != nil || afterID < 0 {
		afterID = 0
	}
	for _, data := range h.service.RecentExecutionLogsSince(id, afterID) {
		payload, _ := json.Marshal(data)
		c.Writer.Write([]byte("event: execution.log\ndata: "))
		c.Writer.Write(payload)
		c.Writer.Write([]byte("\n\n"))
	}
	flusher.Flush()

	for {
		select {
		case evt := <-events:
			data, ok := evt.Data.(map[string]interface{})
			if !ok {
				continue
			}
			execID, ok := data["execution_id"].(int64)
			if !ok {
				continue
			}
			if execID != id {
				continue
			}
			payload, _ := json.Marshal(data)
			c.Writer.Write([]byte("event: "))
			c.Writer.Write([]byte(evt.Type))
			c.Writer.Write([]byte("\ndata: "))
			c.Writer.Write(payload)
			c.Writer.Write([]byte("\n\n"))
			flusher.Flush()

			if evt.Type == "execution.completed" {
				return
			}

		case <-c.Request.Context().Done():
			return

		case <-time.After(30 * time.Second):
			c.Writer.Write([]byte("event: ping\ndata: {}\n\n"))
			flusher.Flush()
		}
	}
}
