package handler

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/LerkoX/flowx-studio/internal/service"
	"github.com/gin-gonic/gin"
)

// YAML 快照 API（workflow 模板 / execution 运行时快照同构）：
// 列表 / 详情 / diff(unified) / restore。
// restore 为 append-only：追加一条 source=restore 的新版本；execution 侧
// 另含两步法（写回目标版本 + 受影响节点及其下游 ResetFromNode）。

// snapshotService 取快照服务（未装配时 500 并返回 false）
func (h *WorkflowHandler) snapshotService(c *gin.Context) (*service.SnapshotService, bool) {
	svc := h.service.Snapshots()
	if svc == nil {
		Error(c, http.StatusInternalServerError, "snapshot service not initialized")
		return nil, false
	}
	return svc, true
}

// parseSnapshotPage 解析分页参数（默认 1/50，page_size 上限 100）
func parseSnapshotPage(c *gin.Context) (page, pageSize int, ok bool) {
	page, _ = strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ = strconv.Atoi(c.DefaultQuery("page_size", "50"))
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 100 {
		Error(c, http.StatusBadRequest, "page_size must be <= 100")
		return 0, 0, false
	}
	return page, pageSize, true
}

// parseSnapshotRevision 解析路径参数 revision
func parseSnapshotRevision(c *gin.Context) (int64, bool) {
	rev, err := strconv.ParseInt(c.Param("revision"), 10, 64)
	if err != nil || rev < 1 {
		Error(c, http.StatusBadRequest, "invalid revision")
		return 0, false
	}
	return rev, true
}

// parseSnapshotAgainst 解析 diff 的 against 参数：
// 缺省=与当前活内容比（内部 to=0）；显式 against=0 非法。
func parseSnapshotAgainst(c *gin.Context) (int64, bool) {
	raw := c.Query("against")
	if raw == "" {
		return 0, true
	}
	against, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || against < 1 {
		Error(c, http.StatusBadRequest, "invalid against revision (omit to compare with current)")
		return 0, false
	}
	return against, true
}

// parseSnapshotContext 解析 diff 上下文行数（0~10，默认 3）
func parseSnapshotContext(c *gin.Context) int {
	ctx, err := strconv.Atoi(c.DefaultQuery("context", "3"))
	if err != nil || ctx < 0 {
		return 3
	}
	if ctx > 10 {
		return 10
	}
	return ctx
}

// ---------- workflow 快照 ----------

// ListWorkflowSnapshots GET /workflows/:id/snapshots?page=1&page_size=50&with_stat=true
func (h *WorkflowHandler) ListWorkflowSnapshots(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	if _, err := h.service.Get(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	page, pageSize, ok := parseSnapshotPage(c)
	if !ok {
		return
	}
	resp, err := svc.List("workflow", id, page, pageSize, c.Query("with_stat") == "true")
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}
	Success(c, resp)
}

// GetWorkflowSnapshot GET /workflows/:id/snapshots/:revision（含 yaml 原文）
func (h *WorkflowHandler) GetWorkflowSnapshot(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	if _, err := h.service.Get(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	snap, err := svc.Get("workflow", id, rev)
	if err != nil {
		Error(c, snapshotErrorStatus(err), err.Error())
		return
	}
	Success(c, service.SnapshotDetail{WorkflowYAMLSnapshot: *snap, YAML: snap.YAMLContent})
}

// GetWorkflowSnapshotDiff GET /workflows/:id/snapshots/:revision/diff?against=<rev>
// 路径 revision 为 diff 的 from 侧；against 为 to 侧，缺省=与当前活内容比（against=0 非法）
func (h *WorkflowHandler) GetWorkflowSnapshotDiff(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	against, ok := parseSnapshotAgainst(c)
	if !ok {
		return
	}
	if _, err := h.service.Get(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	result, err := svc.Diff("workflow", id, rev, against, parseSnapshotContext(c))
	if err != nil {
		Error(c, snapshotErrorStatus(err), err.Error())
		return
	}
	Success(c, result)
}

// RestoreWorkflowSnapshot POST /workflows/:id/snapshots/:revision/restore
// body 可选 {"note":"..."}
func (h *WorkflowHandler) RestoreWorkflowSnapshot(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid workflow id")
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	var req struct {
		Note string `json:"note"`
	}
	if c.Request.Body != nil {
		_ = c.ShouldBindJSON(&req) // 空 body 视为不传 note
	}

	result, err := h.service.RestoreWorkflowSnapshot(id, rev, req.Note)
	if err != nil {
		Error(c, workflowRestoreErrorStatus(err), err.Error())
		return
	}
	Success(c, result)
}

// ---------- execution 快照 ----------

// ListExecutionSnapshots GET /executions/:id/snapshots
// 内容为剥离 runtime 段的运行时快照版本
func (h *WorkflowHandler) ListExecutionSnapshots(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	if _, err := h.service.GetExecution(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	page, pageSize, ok := parseSnapshotPage(c)
	if !ok {
		return
	}
	resp, err := svc.List("execution", id, page, pageSize, c.Query("with_stat") == "true")
	if err != nil {
		Error(c, http.StatusInternalServerError, err.Error())
		return
	}
	Success(c, resp)
}

// GetExecutionSnapshot GET /executions/:id/snapshots/:revision
func (h *WorkflowHandler) GetExecutionSnapshot(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	if _, err := h.service.GetExecution(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	snap, err := svc.Get("execution", id, rev)
	if err != nil {
		Error(c, snapshotErrorStatus(err), err.Error())
		return
	}
	Success(c, service.SnapshotDetail{WorkflowYAMLSnapshot: *snap, YAML: snap.YAMLContent})
}

// GetExecutionSnapshotDiff GET /executions/:id/snapshots/:revision/diff?against=<rev>
// 路径 revision 为 from 侧；against 缺省=与 executions.runtime_yaml 剥离后比较
func (h *WorkflowHandler) GetExecutionSnapshotDiff(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	svc, ok := h.snapshotService(c)
	if !ok {
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	against, ok := parseSnapshotAgainst(c)
	if !ok {
		return
	}
	if _, err := h.service.GetExecution(id); err != nil {
		Error(c, http.StatusNotFound, err.Error())
		return
	}
	result, err := svc.Diff("execution", id, rev, against, parseSnapshotContext(c))
	if err != nil {
		Error(c, snapshotErrorStatus(err), err.Error())
		return
	}
	Success(c, result)
}

// RestoreExecutionSnapshot POST /executions/:id/snapshots/:revision/restore
// body 可选 {"note":"...", "node":"B"}（node 覆盖自动计算的 reset 起点）。
// running/pending/paused 拒绝 → 409
func (h *WorkflowHandler) RestoreExecutionSnapshot(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		Error(c, http.StatusBadRequest, "invalid execution id")
		return
	}
	rev, ok := parseSnapshotRevision(c)
	if !ok {
		return
	}
	var req struct {
		Note string `json:"note"`
		Node string `json:"node"`
	}
	if c.Request.Body != nil {
		_ = c.ShouldBindJSON(&req) // 空 body 视为不传
	}

	result, err := h.service.RestoreExecutionSnapshot(id, rev, req.Node, req.Note)
	if err != nil {
		Error(c, executionRestoreErrorStatus(err), err.Error())
		return
	}
	Success(c, gin.H{
		"executionId": id,
		"restored":    true,
		"deduped":     result.Deduped,
		"revision":    result.Revision,
		"resetNodes":  result.ResetNodes,
	})
}

// ---------- 错误码映射（契约 §5.3） ----------

// snapshotErrorStatus 快照读取类错误：404（不存在）/ 其余 500
func snapshotErrorStatus(err error) int {
	if errors.Is(err, service.ErrSnapshotNotFound) {
		return http.StatusNotFound
	}
	return http.StatusInternalServerError
}

// workflowRestoreErrorStatus workflow restore 错误映射：
// 404 不存在 / 409 乐观锁冲突 / 400 校验失败 / 500 其余 DB 错误
func workflowRestoreErrorStatus(err error) int {
	switch {
	case errors.Is(err, service.ErrWorkflowConflict):
		return http.StatusConflict
	case errors.Is(err, service.ErrSnapshotNotFound):
		return http.StatusNotFound
	case strings.Contains(err.Error(), "not found"):
		return http.StatusNotFound
	case strings.HasPrefix(err.Error(), "validation failed"):
		return http.StatusBadRequest
	default:
		return http.StatusInternalServerError
	}
}

// executionRestoreErrorStatus execution restore 错误映射：
// 409 运行中拒绝 / 404 不存在 / 400 参数与图计算/引擎保护性拒绝 /
// 500 持久化与导出失败（service 侧包装为 "failed to persist/export"）
func executionRestoreErrorStatus(err error) int {
	switch {
	case errors.Is(err, service.ErrExecutionRunning):
		return http.StatusConflict
	case errors.Is(err, service.ErrSnapshotNotFound):
		return http.StatusNotFound
	case strings.HasPrefix(err.Error(), "execution not found"):
		return http.StatusNotFound
	case strings.Contains(err.Error(), "failed to persist restore"),
		strings.Contains(err.Error(), "failed to export execution snapshot"):
		return http.StatusInternalServerError
	default:
		return http.StatusBadRequest
	}
}
