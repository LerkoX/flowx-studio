package service

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/event"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"github.com/LerkoX/flowx-studio/internal/validator"
	"github.com/LerkoX/flowx/logger"
)

// WorkflowService 工作流服务
type WorkflowService struct {
	db        *db.DB
	runtime   *runtime.Adapter
	eventBus  *event.Bus
	validator *validator.WorkflowValidator
	nodeSvc   *NodeService
	audit     *AuditService
	executors *ExecutorService
	sysCfg    *SystemConfigService
	logRing   *LogRingBuffer
	metaMu    sync.Mutex
	metaCache map[int64]map[string]interface{}
	// 节点预览来源注册表：节点经 stdout 标记上报帧地址（推理服务 HTTP 端点），
	// 这里按 execID/nodeID 记录 base/token/jobID（供节点级中断与服务代理解析）；
	// 帧本体由媒体物化层落盘后经 media 出口供给。瞬态数据：内存态，不落库。
	previewMu   sync.Mutex
	previewSrcs map[string]*previewSource
	// 节点媒体产物物化缓存（路线 A）：marker 声明的第三方媒体来源落盘，
	// 统一经 media 出口供给；nil 表示未启用（兼容旧中转直拉路径）
	mediaCache *MediaStore
}

// NewWorkflowService 创建工作流服务
func NewWorkflowService(database *db.DB, rt *runtime.Adapter, bus *event.Bus, nodeSvc *NodeService) *WorkflowService {
	svc := &WorkflowService{
		db:          database,
		runtime:     rt,
		eventBus:    bus,
		validator:   validator.NewWorkflowValidator(),
		nodeSvc:     nodeSvc,
		logRing:     NewLogRingBuffer(1000),
		metaCache:   make(map[int64]map[string]interface{}),
		previewSrcs: make(map[string]*previewSource),
	}
	rt.OnLog(svc.handleLogEntry)
	// 执行完成时持久化运行时快照（含各节点/步骤状态），供无状态续跑恢复
	rt.SetExportHandler(svc.saveRuntimeSnapshot)
	return svc
}

// SetMediaStore 装配媒体产物物化缓存（路线 A）。未装配时 marker 只更新来源
// 注册表并广播进度事件，不物化落盘。
func (s *WorkflowService) SetMediaStore(m *MediaStore) { s.mediaCache = m }

// GetExecutionMedia 列出某执行已物化的节点媒体产物（刷新/回放恢复用，扫盘不落库）。
func (s *WorkflowService) GetExecutionMedia(execID int64) []MediaItem {
	if s.mediaCache == nil {
		return nil
	}
	return s.mediaCache.Index(execID)
}

// saveRuntimeSnapshot 在执行完成的 WorkflowFinish 事件内同步保存快照 YAML
func (s *WorkflowService) saveRuntimeSnapshot(execID int64, snapshotYAML string) {
	fmt.Printf("[debug] saveRuntimeSnapshot exec=%d len=%d\n", execID, len(snapshotYAML))
	if snapshotYAML == "" {
		return
	}
	res, err := s.db.Exec("UPDATE executions SET runtime_yaml = ? WHERE id = ?", snapshotYAML, execID)
	if err != nil {
		fmt.Printf("[debug] saveRuntimeSnapshot exec=%d db error: %v\n", execID, err)
	} else if n, _ := res.RowsAffected(); n == 0 {
		fmt.Printf("[debug] saveRuntimeSnapshot exec=%d no rows affected\n", execID)
	}
}

// SetAudit 注入审计服务（可选）；审计写入失败不影响主流程
func (s *WorkflowService) SetAudit(a *AuditService) {
	s.audit = a
}

// SetExecutors 注入执行器实例服务（可选）；注入后 nodeRef 展开支持
// executor.ref 引用注册实例与全局默认执行器
func (s *WorkflowService) SetExecutors(e *ExecutorService) {
	s.executors = e
}

// SetSystemConfig 注入系统配置服务（可选）；用于最大并发执行数限制
func (s *WorkflowService) SetSystemConfig(cfg *SystemConfigService) {
	s.sysCfg = cfg
}

// executorResolver 供 ExpandWorkflowConfig 解析执行器实例；
// 未注入 ExecutorService 时返回 nil（展开器回退匿名实例合成）
func (s *WorkflowService) executorResolver() runtime.ExecutorResolver {
	if s.executors == nil {
		return nil
	}
	return s.executors.ResolveForNode
}

// executorTypeResolver 供 ExpandWorkflowConfig 按类型选择注册执行器实例（多 Docker 场景）。
func (s *WorkflowService) executorTypeResolver() runtime.ExecutorTypeResolver {
	if s.executors == nil {
		return nil
	}
	return s.executors.ResolveTypeForNode
}

// auditRecord 静默记录审计日志
func (s *WorkflowService) auditRecord(action, resourceID, detail string) {
	if s.audit != nil {
		_ = s.audit.Record(action, "workflow", resourceID, detail)
	}
}

// List 获取工作流列表
// ListFilter 工作流列表过滤条件。
// Search 模糊匹配名称/备注/YAML 配置全文；Node 匹配定义中引用的 nodeRef
// （精确到 "<name>@" 前缀，避免子串误伤，如 flux-sampler 不会命中
// flux-sampler-xl）；ExecStatus 按「最近一次执行」的状态过滤
// （success|failed|running|cancelled|never，running 含 pending/paused）。
type ListFilter struct {
	Status     string
	Search     string
	Node       string
	ExecStatus string
}

func (s *WorkflowService) List(f ListFilter, page, pageSize int) (*model.PaginatedResponse, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}

	var conditions []string
	var args []interface{}

	if f.Status != "" {
		conditions = append(conditions, "status = ?")
		args = append(args, f.Status)
	}
	if f.Search != "" {
		conditions = append(conditions, "(name LIKE ? OR description LIKE ? OR yaml_config LIKE ?)")
		args = append(args, "%"+f.Search+"%", "%"+f.Search+"%", "%"+f.Search+"%")
	}
	if f.Node != "" {
		conditions = append(conditions, "yaml_config LIKE ?")
		args = append(args, "%"+f.Node+"@%")
	}
	switch f.ExecStatus {
	case "never":
		conditions = append(conditions, "NOT EXISTS (SELECT 1 FROM executions WHERE workflow_id = workflows.id)")
	case "running":
		conditions = append(conditions,
			"(SELECT status FROM executions WHERE workflow_id = workflows.id ORDER BY id DESC LIMIT 1) IN ('running','pending','paused')")
	case "success", "failed", "cancelled":
		conditions = append(conditions,
			"(SELECT status FROM executions WHERE workflow_id = workflows.id ORDER BY id DESC LIMIT 1) = ?")
		args = append(args, f.ExecStatus)
	}

	whereClause := ""
	if len(conditions) > 0 {
		whereClause = "WHERE " + strings.Join(conditions, " AND ")
	}

	var total int
	if err := s.db.Get(&total, "SELECT COUNT(*) FROM workflows "+whereClause, args...); err != nil {
		return nil, fmt.Errorf("failed to count workflows: %w", err)
	}

	query := "SELECT * FROM workflows " + whereClause + " ORDER BY pinned DESC, pinned_at DESC, created_at DESC LIMIT ? OFFSET ?"
	args = append(args, pageSize, (page-1)*pageSize)

	var workflows []model.Workflow
	if err := s.db.Select(&workflows, query, args...); err != nil {
		return nil, fmt.Errorf("failed to list workflows: %w", err)
	}

	// 执行统计随列表返回（卡片展示运行中/成功/失败次数）。
	// 单独聚合一次而非逐条查询，避免 N+1；统计失败不阻断列表。
	stats, err := s.executionStats(workflows)
	if err != nil {
		log.Printf("failed to aggregate workflow execution stats: %v", err)
	}

	items := make([]model.WorkflowListItem, 0, len(workflows))
	for i := range workflows {
		// 列表项同样带内容版本号：列表页点进画布会直接以该对象进入编辑，
		// 后续 PUT 的乐观锁基线取自这里
		workflows[i].Revision = ComputeRevision(&workflows[i])
		items = append(items, model.WorkflowListItem{
			Workflow: workflows[i],
			Stats:    stats[workflows[i].ID],
		})
	}

	return &model.PaginatedResponse{
		Items:    items,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

// executionStats 按 workflow_id 聚合 executions 表的执行次数。
// Running 口径：running | pending | paused；Cancelled 单独计数。
// 返回 map[workflowID]*WorkflowStats，无执行记录的 workflow 不在 map 中（调用方置 nil）。
func (s *WorkflowService) executionStats(workflows []model.Workflow) (map[int64]*model.WorkflowStats, error) {
	result := make(map[int64]*model.WorkflowStats)
	if len(workflows) == 0 {
		return result, nil
	}

	ids := make([]int64, 0, len(workflows))
	placeholders := make([]string, 0, len(workflows))
	for _, wf := range workflows {
		ids = append(ids, wf.ID)
		placeholders = append(placeholders, "?")
	}

	query := `SELECT workflow_id,
		COUNT(*) AS total,
		COALESCE(SUM(CASE WHEN status IN ('running','pending','paused') THEN 1 ELSE 0 END), 0) AS running,
		COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success,
		COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
		COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled
	FROM executions WHERE workflow_id IN (` + strings.Join(placeholders, ",") + `)
	GROUP BY workflow_id`

	type row struct {
		WorkflowID int64 `db:"workflow_id"`
		model.WorkflowStats
	}
	var rows []row
	args := make([]interface{}, 0, len(ids))
	for _, id := range ids {
		args = append(args, id)
	}
	if err := s.db.Select(&rows, query, args...); err != nil {
		return result, err
	}
	for i := range rows {
		stats := rows[i].WorkflowStats
		result[rows[i].WorkflowID] = &stats
	}
	return result, nil
}

// Get 获取工作流详情
func (s *WorkflowService) Get(id int64) (*model.Workflow, error) {
	var wf model.Workflow
	if err := s.db.Get(&wf, "SELECT * FROM workflows WHERE id = ?", id); err != nil {
		if err == sql.ErrNoRows {
			return nil, fmt.Errorf("workflow not found")
		}
		return nil, fmt.Errorf("failed to get workflow: %w", err)
	}
	wf.Revision = ComputeRevision(&wf)
	return &wf, nil
}

// Create 创建工作流
func (s *WorkflowService) Create(req *model.Workflow) (*model.Workflow, error) {
	if err := s.validator.ValidateWorkflow(req); err != nil {
		return nil, fmt.Errorf("validation failed: %w", err)
	}

	if req.Status == "" {
		req.Status = "draft"
	}

	result, err := s.db.Exec(`
		INSERT INTO workflows (name, description, intent, yaml_config, status)
		VALUES (?, ?, ?, ?, ?)
	`, req.Name, req.Description, req.Intent, req.YAMLConfig, req.Status)
	if err != nil {
		return nil, fmt.Errorf("failed to create workflow: %w", err)
	}

	id, _ := result.LastInsertId()
	req.ID = id
	// 创建响应同样带内容版本号：客户端创建后立即进入编辑时，首个 PUT 就有乐观锁基线
	req.Revision = ComputeRevision(req)

	s.auditRecord("create_workflow", fmt.Sprintf("%d", id), "name="+req.Name)
	s.eventBus.Publish(event.Event{
		Type: "workflow.created",
		Data: req,
	})

	return req, nil
}

// ErrWorkflowConflict 乐观锁冲突：PUT 携带的 baseRevision 与当前内容版本不一致，
// 说明该工作流在客户端编辑期间被他端（另一标签页/设备/CLI）修改过。
var ErrWorkflowConflict = fmt.Errorf("workflow was modified by another client, please refresh and retry")

// ComputeRevision 计算工作流可变字段的内容版本号（乐观锁基线）。
// 覆盖 PUT 会整体写回的所有字段；内容与版本一一对应 ⇒ 客户端自己 PUT 成功后
// 本地 revision 依然有效，不会因自己的写入误判冲突。
func ComputeRevision(wf *model.Workflow) string {
	h := sha256.New()
	for _, s := range []string{wf.Name, wf.Description, wf.Intent, wf.YAMLConfig, wf.Status} {
		io.WriteString(h, s)
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// Update 更新工作流
func (s *WorkflowService) Update(id int64, req *model.Workflow) error {
	if err := s.validator.ValidateWorkflow(req); err != nil {
		return fmt.Errorf("validation failed: %w", err)
	}

	// 乐观锁：客户端声明了编辑基线（baseRevision）时必须与当前内容版本一致，
	// 否则拒绝（防陈旧客户端整量覆盖他端最新修改）；未声明则兼容旧行为直接写。
	if req.BaseRevision != "" {
		cur, err := s.Get(id)
		if err != nil {
			return err
		}
		if ComputeRevision(cur) != req.BaseRevision {
			return fmt.Errorf("%w (id=%d)", ErrWorkflowConflict, id)
		}
	}

	_, err := s.db.Exec(`
		UPDATE workflows SET
			name = ?, description = ?, intent = ?, yaml_config = ?, status = ?,
			updated_at = CURRENT_TIMESTAMP
		WHERE id = ?
	`, req.Name, req.Description, req.Intent, req.YAMLConfig, req.Status, id)
	if err != nil {
		return fmt.Errorf("failed to update workflow: %w", err)
	}

	req.ID = id
	s.auditRecord("update_workflow", fmt.Sprintf("%d", id), "name="+req.Name)
	s.eventBus.Publish(event.Event{
		Type: "workflow.updated",
		Data: req,
	})

	return nil
}

// Delete 删除工作流
func (s *WorkflowService) Delete(id int64) error {
	_, err := s.db.Exec("DELETE FROM workflows WHERE id = ?", id)
	if err != nil {
		return fmt.Errorf("failed to delete workflow: %w", err)
	}

	s.auditRecord("delete_workflow", fmt.Sprintf("%d", id), "")
	s.eventBus.Publish(event.Event{
		Type: "workflow.deleted",
		Data: map[string]int64{"id": id},
	})

	return nil
}

// SetPinned 置顶/取消置顶。置顶记录 pinned_at 用于同置顶内倒序；
// 走独立入口而非 Update，避免触发 yamlConfig 乐观锁校验（置顶不是内容变更）。
func (s *WorkflowService) SetPinned(id int64, pinned bool) (*model.Workflow, error) {
	var pinnedAt *time.Time
	if pinned {
		now := time.Now()
		pinnedAt = &now
	}
	res, err := s.db.Exec("UPDATE workflows SET pinned = ?, pinned_at = ? WHERE id = ?", pinned, pinnedAt, id)
	if err != nil {
		return nil, fmt.Errorf("failed to set pinned: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, fmt.Errorf("workflow not found")
	}
	wf, err := s.Get(id)
	if err != nil {
		return nil, err
	}
	s.auditRecord("pin_workflow", fmt.Sprintf("%d", id), fmt.Sprintf("pinned=%v", pinned))
	s.eventBus.Publish(event.Event{Type: "workflow.updated", Data: wf})
	return wf, nil
}

// ErrTooManyConcurrentExecutions 达到系统配置 max_concurrent_executions 上限
var ErrTooManyConcurrentExecutions = fmt.Errorf("too many concurrent executions")

// Run 执行工作流
func (s *WorkflowService) Run(id int64, params map[string]interface{}, dryRun bool) (int64, string, error) {
	wf, err := s.Get(id)
	if err != nil {
		return 0, "", err
	}

	if err := s.validator.ValidateWorkflow(wf); err != nil {
		return 0, "", fmt.Errorf("workflow YAML invalid: %w", err)
	}

	// 并发执行数限制：running 状态的执行达到上限时直接拒绝（HTTP 409）
	if s.sysCfg != nil {
		maxConcurrent := s.sysCfg.GetInt("max_concurrent_executions", 5)
		var running int
		if err := s.db.Get(&running, "SELECT COUNT(*) FROM executions WHERE status = 'running'"); err != nil {
			return 0, "", fmt.Errorf("failed to count running executions: %w", err)
		}
		if running >= maxConcurrent {
			return 0, "", fmt.Errorf("%w (limit %d)", ErrTooManyConcurrentExecutions, maxConcurrent)
		}
	}

	result, err := s.db.Exec(`
		INSERT INTO executions (workflow_id, status, trigger, started_at)
		VALUES (?, ?, ?, ?)
	`, id, "running", "manual", time.Now())
	if err != nil {
		return 0, "", fmt.Errorf("failed to create execution: %w", err)
	}

	execID, _ := result.LastInsertId()

	s.auditRecord("run_workflow", fmt.Sprintf("%d", id), fmt.Sprintf("name=%s execution=%d", wf.Name, execID))
	s.setExecutionMetadata(execID, "running", "manual", nil, nil, "")

	go s.runWorkflow(execID, wf)

	return execID, fmt.Sprintf("/api/v1/executions/%d/stream", execID), nil
}

// ContinueExecution 继续运行已结束的执行实例（无状态：从 DB 快照重建，server 重启后亦可续跑）。
// 流程：读 executions.runtime_yaml（执行完成时导出的快照）→ LoadExecution 恢复实例
// 并注入 metadata_json 中的历史节点输出 → 有 yaml 时 UpdateConfig 比对更新图 → Rerun
// 增量执行（已终结节点跳过）。执行记录沿用同一 execID：状态回到 running，日志与节点记录追加。
func (s *WorkflowService) ContinueExecution(execID int64, yamlContent string) error {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	if err := s.updateExecutionGraph(execID, yamlContent); err != nil {
		return err
	}

	if err := s.runtime.ContinueExecution(context.Background(), execID); err != nil {
		return err
	}

	s.auditRecord("continue_execution", fmt.Sprintf("%d", execID),
		fmt.Sprintf("workflow=%d yaml_updated=%v", exec.WorkflowID, yamlContent != ""))
	return nil
}

// UpdateExecutionSnapshot 仅更新已结束执行实例的快照图（追加/修改未运行节点），不运行。
// 更新即持久化到 executions.runtime_yaml 并广播 execution.updated（前端回放态画布
// 增量刷新，新增节点以 idle 入场）；之后可通过 continue（不带 yaml）按需触发执行。
func (s *WorkflowService) UpdateExecutionSnapshot(execID int64, yamlContent string) error {
	if yamlContent == "" {
		return fmt.Errorf("yaml is required: 仅更新快照必须提供新 YAML（execution continue --file <f> --no-run）")
	}
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	if err := s.updateExecutionGraph(execID, yamlContent); err != nil {
		return err
	}

	s.eventBus.Publish(event.Event{
		Type: "execution.updated",
		Data: map[string]interface{}{
			"execution_id": execID,
			"workflow_id":  exec.WorkflowID,
		},
	})
	s.auditRecord("update_execution_snapshot", fmt.Sprintf("%d", execID),
		fmt.Sprintf("workflow=%d", exec.WorkflowID))
	return nil
}

// ResetExecutionFromNode 把指定节点及其全部下游重置为未执行态（不运行）：
// 之后可 ContinueExecution（可带修改后的 YAML）从该节点开始重跑，上游节点
// 输出继续复用。返回被重置的节点 ID 列表（BFS 序，含起点自身）。
//
// 状态检查与 continue 同款（仅终态可重置）；引擎负责图遍历与状态清理
// （flowx Runtime.ResetFromNode），本层负责快照持久化、execution_nodes
// 记录重置与 metadata 输出键清理。
func (s *WorkflowService) ResetExecutionFromNode(execID int64, nodeID string) ([]string, error) {
	if nodeID == "" {
		return nil, fmt.Errorf("node id is required")
	}
	exec, err := s.GetExecution(execID)
	if err != nil {
		return nil, err
	}
	switch exec.Status {
	case "running", "pending", "paused":
		return nil, fmt.Errorf("execution %d is %s, cannot reset (paused executions use resume)", execID, exec.Status)
	}
	if exec.RuntimeYAML == nil || *exec.RuntimeYAML == "" {
		return nil, fmt.Errorf("execution %d has no runtime snapshot (创建于快照功能上线前)，无法重置", execID)
	}

	metadataValues := s.executionMetadataValues(exec)
	if err := s.runtime.LoadExecution(context.Background(), execID, *exec.RuntimeYAML, metadataValues); err != nil {
		return nil, err
	}
	reset, err := s.runtime.ResetFromNode(context.Background(), execID, nodeID)
	if err != nil {
		return nil, err
	}

	// 快照持久化：节点运行时状态已清，下次 LoadExecution/前端回放即未执行态
	if snapshot, err := s.runtime.ExportExecutionConfig(execID); err == nil && snapshot != "" {
		s.saveRuntimeSnapshot(execID, snapshot)
	}

	// DB 节点记录重置为 pending（输出/时间/错误清空）
	if len(reset) > 0 {
		placeholders := make([]string, len(reset))
		args := make([]interface{}, 0, len(reset)+1)
		args = append(args, execID)
		for i, id := range reset {
			placeholders[i] = "?"
			args = append(args, id)
		}
		query := "UPDATE execution_nodes SET status = 'pending', started_at = NULL, completed_at = NULL, duration_ms = NULL, output = NULL, error = NULL WHERE execution_id = ? AND node_id IN (" +
			strings.Join(placeholders, ",") + ")"
		if _, err := s.db.Exec(query, args...); err != nil {
			return nil, fmt.Errorf("reset node records: %w", err)
		}
	}

	// metadata 中被重置节点的输出键（<nodeID>.<field>）清理：下游重跑时
	// 模板绑定按新输出重新渲染，不残留旧值
	s.pruneResetNodesMetadata(execID, reset)

	s.eventBus.Publish(event.Event{
		Type: "execution.updated",
		Data: map[string]interface{}{
			"execution_id": execID,
			"workflow_id":  exec.WorkflowID,
		},
	})
	s.auditRecord("reset_execution_from_node", fmt.Sprintf("%d", execID),
		fmt.Sprintf("node=%s reset=%d", nodeID, len(reset)))
	return reset, nil
}

// pruneResetNodesMetadata 从执行 metadata（DB 与内存缓存）删除被重置节点的
// 输出键（<nodeID>.<field> 前缀匹配）
func (s *WorkflowService) pruneResetNodesMetadata(execID int64, nodeIDs []string) {
	if len(nodeIDs) == 0 {
		return
	}
	s.metaMu.Lock()
	defer s.metaMu.Unlock()
	prune := func(meta map[string]interface{}) {
		for _, nodeID := range nodeIDs {
			prefix := nodeID + "."
			for k := range meta {
				if strings.HasPrefix(k, prefix) {
					delete(meta, k)
				}
			}
		}
	}
	var existing sql.NullString
	if err := s.db.Get(&existing, "SELECT metadata_json FROM executions WHERE id = ?", execID); err == nil && existing.Valid && existing.String != "" {
		var snap map[string]interface{}
		if err := json.Unmarshal([]byte(existing.String), &snap); err == nil {
			if meta, _ := snap["metadata"].(map[string]interface{}); len(meta) > 0 {
				prune(meta)
				if raw, err := json.Marshal(snap); err == nil {
					_, _ = s.db.Exec("UPDATE executions SET metadata_json = ? WHERE id = ?", string(raw), execID)
				}
			}
		}
	}
	if cache, ok := s.metaCache[execID]; ok {
		if meta, _ := cache["metadata"].(map[string]interface{}); meta != nil {
			prune(meta)
		}
	}
}

// updateExecutionGraph 续跑/快照更新的公共部分：状态检查 → 读快照与历史 metadata →
// LoadExecution 重建实例 → 有 yaml 时展开+校验+UpdateConfig 比对更新图 → 持久化新快照。
func (s *WorkflowService) updateExecutionGraph(execID int64, yamlContent string) error {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	switch exec.Status {
	case "running", "pending", "paused":
		return fmt.Errorf("execution %d is %s, cannot continue (paused executions use resume)", execID, exec.Status)
	}

	// 读取运行时快照与历史 metadata
	if exec.RuntimeYAML == nil || *exec.RuntimeYAML == "" {
		return fmt.Errorf("execution %d has no runtime snapshot (创建于快照功能上线前)，无法续跑", execID)
	}
	metadataValues := s.executionMetadataValues(exec)

	if err := s.runtime.LoadExecution(context.Background(), execID, *exec.RuntimeYAML, metadataValues); err != nil {
		return err
	}

	if yamlContent != "" {
		// 提交的 YAML 视为「快照的修改版」：已物化的旧节点（带 steps）被展开器
		// 原样跳过，仅新节点（nodeRef 形式、无 steps）展开。展开结果依赖执行器
		// 注册表等可变状态，旧节点不重展开是保证与快照比对一致的关键
		if s.nodeSvc != nil {
			expanded, err := runtime.ExpandWorkflowConfigWithTypeResolver(yamlContent, s.expandLookup, s.executorResolver(), s.executorTypeResolver())
			if err != nil {
				return fmt.Errorf("failed to expand nodeRef: %w", err)
			}
			yamlContent = expanded
		}
		// 新展开节点注入运行时上下文（同一 execID 下与快照中旧节点的注入值一致，幂等）
		if injected, err := runtime.InjectRuntimeContext(yamlContent, execID); err == nil {
			yamlContent = injected
		}
		// 校验放在展开之后：新节点的 executor 由展开器填充，物化旧节点自带 executor
		wf := &model.Workflow{YAMLConfig: yamlContent}
		if src, err := s.Get(exec.WorkflowID); err == nil {
			wf.Name = src.Name
		}
		if err := s.validator.ValidateWorkflow(wf); err != nil {
			return fmt.Errorf("workflow YAML invalid: %w", err)
		}
		if err := s.runtime.UpdateExecutionConfig(context.Background(), execID, yamlContent); err != nil {
			return err
		}
		// 图更新成功后立即持久化新快照：快照是执行实例的单一事实来源，
		// “改完未跑/运行中途”期间前端渲染与再次续跑都应看到新图
		if snapshot, err := s.runtime.ExportExecutionConfig(execID); err == nil && snapshot != "" {
			s.saveRuntimeSnapshot(execID, snapshot)
		}
	}
	return nil
}

// PauseExecution 暂停运行中的执行实例。引擎为层边界暂停：状态立即置为 PAUSED，
// 当前并发层节点执行完后在层边界挂起（不中断运行中的节点）。DB 状态由
// WorkflowPaused 事件经事件桥落库为 paused（见 persistRuntimeEvent）。
// 暂停即导出运行时快照（此处一次 + WorkflowPaused 事件一次），server 重启后
// 可从暂停点恢复（见 ResumeExecution 的重建分支）。
func (s *WorkflowService) PauseExecution(execID int64) error {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	if exec.Status != "running" {
		return fmt.Errorf("execution %d is %s, only running executions can be paused", execID, exec.Status)
	}
	if err := s.runtime.PauseExecution(context.Background(), execID); err != nil {
		if strings.Contains(err.Error(), "not found") {
			return fmt.Errorf("execution %d 的实例已不在 server 内存中（server 重启过），状态为残留记录，无法暂停", execID)
		}
		return err
	}
	// 立即导出快照：覆盖「暂停后、层边界前 server 崩溃」的场景。此刻当前层节点
	// 可能仍为 RUNNING，重建恢复时这些节点会重跑（at-least-once）；层边界到达后
	// WorkflowPaused 事件会再次导出干净状态的快照覆盖之
	if snapshot, err := s.runtime.ExportExecutionConfig(execID); err == nil && snapshot != "" {
		s.saveRuntimeSnapshot(execID, snapshot)
	}
	// 立即落库并广播：暂停在层边界才生效，若等引擎 WorkflowPaused 事件再更新，
	// 当前层有长耗时节点时 UI 会长时间无反馈。引擎事件到达后重复写入相同状态（幂等）
	_, _ = s.db.Exec("UPDATE executions SET status = ? WHERE id = ?", "paused", execID)
	s.setExecutionMetadata(execID, "paused", "", nil, nil, "")
	s.eventBus.Publish(event.Event{
		Type: "execution_paused",
		Data: map[string]interface{}{"execution_id": execID, "status": "paused"},
	})
	s.auditRecord("pause_execution", fmt.Sprintf("%d", execID), fmt.Sprintf("workflow=%d", exec.WorkflowID))
	return nil
}

// ResumeExecution 恢复已暂停的执行实例。实例在内存时直接 Resume；不在内存
// （server 重启过）时从暂停时导出的运行时快照重建实例并增量续跑（已终结节点
// 跳过，暂停时 RUNNING 的节点重跑），与 ContinueExecution 的恢复路径一致。
func (s *WorkflowService) ResumeExecution(execID int64) error {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	if exec.Status != "paused" {
		return fmt.Errorf("execution %d is %s, only paused executions can be resumed", execID, exec.Status)
	}
	if err := s.runtime.ResumeExecution(context.Background(), execID); err != nil {
		if !strings.Contains(err.Error(), "not found") {
			return err
		}
		// 实例不在内存（server 重启过）：从暂停快照重建并增量续跑
		if exec.RuntimeYAML == nil || *exec.RuntimeYAML == "" {
			return fmt.Errorf("execution %d 的实例已不在 server 内存中且无暂停快照（暂停发生于旧版本），无法恢复，只能重新运行流水线", execID)
		}
		metadataValues := s.executionMetadataValues(exec)
		if err := s.runtime.LoadExecution(context.Background(), execID, *exec.RuntimeYAML, metadataValues); err != nil {
			return fmt.Errorf("failed to rebuild paused execution from snapshot: %w", err)
		}
		if err := s.runtime.ContinueExecution(context.Background(), execID); err != nil {
			return fmt.Errorf("failed to rerun paused execution: %w", err)
		}
	}
	// 立即落库并广播：内存内 Resume 时引擎 WorkflowResumed 事件为幂等重复；
	// 重建路径下 Rerun 会触发 execution_start 事件再次写入 running（幂等）
	_, _ = s.db.Exec("UPDATE executions SET status = ? WHERE id = ?", "running", execID)
	s.setExecutionMetadata(execID, "running", "", nil, nil, "")
	s.eventBus.Publish(event.Event{
		Type: "execution_resumed",
		Data: map[string]interface{}{"execution_id": execID, "status": "running"},
	})
	s.auditRecord("resume_execution", fmt.Sprintf("%d", execID), fmt.Sprintf("workflow=%d", exec.WorkflowID))
	return nil
}

// CancelExecution 取消执行实例（running/paused 均可）。引擎侧取消上下文，
// 运行中的节点进程经 exec.CommandContext 被终止（真终止，区别于层边界暂停）；
// 实例不在内存（server 重启残留记录）时直接落库 cancelled 收尾。
func (s *WorkflowService) CancelExecution(execID int64) error {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return err
	}
	if exec.Status != "running" && exec.Status != "paused" {
		return fmt.Errorf("execution %d is %s, only running/paused executions can be cancelled", execID, exec.Status)
	}
	if err := s.runtime.CancelExecution(context.Background(), execID); err != nil {
		if !strings.Contains(err.Error(), "not found") {
			return err
		}
		// 实例不在内存（server 重启过）：无引擎事件，走下方落库收尾
	}
	// 兜底：向所有仍在运行、且与第三方（推理）服务建立过连接的节点转发中断。
	// 节点进程先收到终止信号（SIGTERM）自行优雅退出并回收自己的后台任务；
	// 但进程被强杀/信号丢失/节点未实现自清时，只有这里能阻止远程任务变孤儿。
	s.interruptRemoteJobs(execID)
	// 立即落库并广播：不依赖引擎事件；在内存时 runWorkflowAsync 轮询收尾与
	// execution_complete 事件随后到达，重复写入相同状态（幂等）
	now := time.Now()
	_, _ = s.db.Exec("UPDATE executions SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ?", "cancelled", now, execID)
	// 兜底：仍挂 running 的节点统一置 cancelled，避免 UI 残留黄灯
	_, _ = s.db.Exec("UPDATE execution_nodes SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE execution_id = ? AND status = 'running'", "cancelled", now, execID)
	s.setExecutionMetadata(execID, "cancelled", "", nil, nil, "")
	s.eventBus.Publish(event.Event{
		Type: "execution_cancelled",
		Data: map[string]interface{}{"execution_id": execID, "status": "cancelled"},
	})
	s.auditRecord("cancel_execution", fmt.Sprintf("%d", execID), fmt.Sprintf("workflow=%d", exec.WorkflowID))
	return nil
}

// GetExecutionYAML 返回执行实例的运行时快照 YAML（已剥离各节点 runtime 状态段）。
// 快照是执行实例的单一事实来源：前端回放态按它渲染图结构与 nodeRef，
// 而非流水线模板。无快照（快照功能上线前的旧执行）时返回空串。
func (s *WorkflowService) GetExecutionYAML(execID int64) (string, error) {
	exec, err := s.GetExecution(execID)
	if err != nil {
		return "", err
	}
	if exec.RuntimeYAML == nil || *exec.RuntimeYAML == "" {
		return "", nil
	}
	return runtime.StripRuntimeSections(*exec.RuntimeYAML), nil
}

// executionMetadataValues 从执行记录的 metadata_json 中提取历史节点输出（扁平 NodeId.key 键值）
func (s *WorkflowService) executionMetadataValues(exec *model.Execution) map[string]interface{} {
	if exec.MetadataJSON == nil || *exec.MetadataJSON == "" {
		return nil
	}
	var snap map[string]interface{}
	if err := json.Unmarshal([]byte(*exec.MetadataJSON), &snap); err != nil {
		return nil
	}
	meta, _ := snap["metadata"].(map[string]interface{})
	if len(meta) == 0 {
		return nil
	}
	return meta
}

// expandLookup 供 ExpandWorkflowConfig 按 nodeRef 引用查找节点，
// 支持 "name"（解析到最新版本）与 "name@version"（精确锁定）两种形式，
// 并填充资产目录/签名 URL（展开器据此生成 cp/curl 引导脚本）。
func (s *WorkflowService) expandLookup(ref string) (*model.Node, error) {
	name, version, err := model.ParseNodeRef(ref)
	if err != nil {
		return nil, err
	}
	node, err := s.nodeSvc.GetByRef(name, version)
	if err != nil {
		return nil, err
	}
	if node == nil {
		return nil, nil // 展开器统一报 "node <ref> not found"
	}
	s.nodeSvc.PrepareAssets(node)
	return node, nil
}

// MockRun 工作流 Mock 执行：校验 YAML 并展开 nodeRef，返回展开后的配置，
// 不创建执行记录、不触发 FlowX Runtime。用于在真实运行前验证工作流可被正确装配。
func (s *WorkflowService) MockRun(id int64) (map[string]interface{}, error) {
	wf, err := s.Get(id)
	if err != nil {
		return nil, err
	}

	if err := s.validator.ValidateWorkflow(wf); err != nil {
		return nil, fmt.Errorf("workflow YAML invalid: %w", err)
	}

	expanded := wf.YAMLConfig
	if s.nodeSvc != nil {
		expanded, err = runtime.ExpandWorkflowConfigWithTypeResolver(wf.YAMLConfig, s.expandLookup, s.executorResolver(), s.executorTypeResolver())
		if err != nil {
			return nil, fmt.Errorf("failed to expand nodeRef: %w", err)
		}
	}

	return map[string]interface{}{
		"valid":        true,
		"expandedYaml": expanded,
	}, nil
}

// pollWorkflowTerminal 轮询直到引擎给出终态（SUCCESS/FAILED/CANCELLED）或实例消失（err）。
// 返回的是循环内捕获的终态：调用方不得出循环后重读状态——RunAsync 在 WorkflowFinish
// 事件后立刻删除实例，重读会跑输拿到空串，把 FAILED 误判成 success（exec-550 事故）。
func pollWorkflowTerminal(getStatus func() (string, error), interval time.Duration) (string, error) {
	for {
		status, err := getStatus()
		if err != nil {
			return "", err
		}
		if status == "SUCCESS" || status == "FAILED" || status == "CANCELLED" {
			return status, nil
		}
		time.Sleep(interval)
	}
}

func (s *WorkflowService) runWorkflow(execID int64, wf *model.Workflow) {
	// 执行结束（任何退出路径，含启动失败）即回收本执行的内存日志环形缓冲区：
	// 否则每个跑过的执行都会留下最多 1000 条日志对象常驻到进程重启。
	// 结束后前端从 DB 读历史日志，不再需要内存回放。
	defer s.logRing.Remove(execID)

	ctx := context.Background()
	startTime := time.Now()

	yamlConfig := wf.YAMLConfig
	if s.nodeSvc != nil {
		expanded, err := runtime.ExpandWorkflowConfigWithTypeResolver(yamlConfig, s.expandLookup, s.executorResolver(), s.executorTypeResolver())
		if err != nil {
			s.db.Exec("UPDATE executions SET status = ?, completed_at = ?, error_message = ? WHERE id = ?",
				"failed", time.Now(), err.Error(), execID)
			s.setExecutionMetadata(execID, "failed", "manual", nil, nil, err.Error())
			s.eventBus.Publish(event.Event{
				Type: "execution.completed",
				Data: map[string]interface{}{
					"execution_id": execID,
					"workflow_id":  wf.ID,
					"status":       "failed",
					"error":        err.Error(),
				},
			})
			return
		}
		yamlConfig = expanded
	}

	// 注入运行时上下文环境变量（FLOWX_EXECUTION_ID / FLOWX_NODE_ID）。
	// 失败（理论上仅序列化问题，上方展开已成功解析同一 YAML）不阻断执行，仅记录日志
	if injected, err := runtime.InjectRuntimeContext(yamlConfig, execID); err != nil {
		s.logExecutionError(execID, "", "failed to inject runtime context: "+err.Error())
	} else {
		yamlConfig = injected
	}

	// 启动即持久化初始运行时快照：执行实例的图从 t=0 起冻结、与模板解耦。
	// 此前快照仅在执行完成（WorkflowFinish）/暂停时导出——运行中的执行无快照，
	// 前端回放态选中它时回退用流水线模板渲染，模板编辑（加节点等）会漏进
	// 运行中执行的回放画面。完成/暂停时 ExportConfig 仍会覆盖为含节点终态的
	// 最新快照（现有行为不变）；启动失败/展开失败路径不经过此处，无副作用
	s.db.Exec("UPDATE executions SET runtime_yaml = ? WHERE id = ?", yamlConfig, execID)

	s.db.Exec("UPDATE executions SET status = ?, started_at = ? WHERE id = ?",
		"running", startTime, execID)

	s.eventBus.Publish(event.Event{
		Type: "execution.started",
		Data: map[string]interface{}{
			"execution_id": execID,
			"workflow_id":  wf.ID,
			"status":       "running",
		},
	})

	err := s.runtime.ExecuteWorkflow(ctx, execID, yamlConfig)
	if err != nil {
		errMsg := err.Error()
		s.logExecutionError(execID, "", "failed to start workflow: "+errMsg)
		s.db.Exec("UPDATE executions SET status = ?, completed_at = ?, error_message = ? WHERE id = ?",
			"failed", time.Now(), errMsg, execID)
		s.setExecutionMetadata(execID, "failed", "manual", nil, nil, errMsg)
		s.eventBus.Publish(event.Event{
			Type: "execution.completed",
			Data: map[string]interface{}{
				"execution_id": execID,
				"workflow_id":  wf.ID,
				"status":       "failed",
				"error":        errMsg,
			},
		})
		return
	}

	// 轮询等待完成：终态必须在循环内捕获，绝不能出循环后重读——RunAsync 在
	// WorkflowFinish 事件后立刻删除实例，重读会跑输拿到空串（err 被忽略），
	// 把 FAILED 误判成 success（exec-550 假阳性事故）
	terminalStatus, workflowErr := pollWorkflowTerminal(func() (string, error) {
		return s.runtime.GetWorkflowStatus(execID)
	}, 500*time.Millisecond)
	finalStatus := strings.ToLower(terminalStatus)

	completedAt := time.Now()
	durationMs := int(time.Since(startTime).Milliseconds())
	var errorMsg, errorNodeID string
	if workflowErr != nil {
		// workflow 实例完成即被 RunAsync 删除，GetWorkflowStatus 可能跑输拿到 not found。
		// 此时 execution_complete 事件先于实例删除进入事件队列，事件桥随后会把引擎
		// 权威终态落库；短暂等待该终态，避免抢在事件桥前面用节点表猜测
		// （竞态窗口内节点可能仍显示 running，猜出来的是错误结论）
		if st := s.waitEventBridgeTerminal(execID, 3*time.Second); st != "" {
			finalStatus = st
		} else {
			// 事件桥超时未落库：按执行节点状态兜底判断
			nodeStatus, nodeID, nodeErrMsg := s.resolveFinalStatusFromNodes(execID)
			finalStatus = nodeStatus
			errorNodeID = nodeID
			if nodeErrMsg != "" {
				errorMsg = nodeErrMsg
				s.logExecutionError(execID, "", "workflow execution failed: "+errorMsg)
			}
		}
	}
	if finalStatus == "" {
		if workflowErr != nil {
			finalStatus = "failed"
		} else {
			finalStatus = "success"
		}
	}
	// CancelExecution 先行落库 cancelled 时尊重该终态：RunAsync 完成即删实例，
	// 上面的状态读取可能跑输拿到空串，不能覆盖回 success/failed
	var dbStatus string
	if err := s.db.Get(&dbStatus, "SELECT status FROM executions WHERE id = ?", execID); err == nil && dbStatus == "cancelled" {
		finalStatus = "cancelled"
	}

	// 失败可解释（ux B-2）：只对 failed 写入错误摘要与首失败节点 ID，
	// success/cancelled 一律不写错误（旧错误一并清空，避免续跑成功后残留）。
	// 节点行内 error 已由 node_complete 事件落库，此处汇总为执行级结论
	if finalStatus == "failed" {
		if errorNodeID == "" || errorMsg == "" {
			nodeID, msg := s.executionFailureSummary(execID)
			if errorNodeID == "" {
				errorNodeID = nodeID
			}
			if errorMsg == "" {
				errorMsg = msg
			}
		}
	} else {
		errorMsg, errorNodeID = "", ""
	}

	s.db.Exec("UPDATE executions SET status = ?, completed_at = ?, duration_ms = ?, error_message = NULLIF(?, ''), error_node_id = NULLIF(?, '') WHERE id = ?",
		finalStatus, completedAt, durationMs, errorMsg, errorNodeID, execID)

	s.setExecutionMetadata(execID, finalStatus, "manual", nil, nil, errorMsg)

	s.eventBus.Publish(event.Event{
		Type: "execution.completed",
		Data: map[string]interface{}{
			"execution_id": execID,
			"workflow_id":  wf.ID,
			"status":       finalStatus,
			"error":        errorMsg,
		},
	})
}

// logExecutionError 写入兜底错误日志，确保启动失败时前端仍能看到日志
func (s *WorkflowService) logExecutionError(execID int64, nodeName, message string) {
	_, _ = s.db.Exec(`
		INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, execID, nodeName, nodeName, "", "error", message, "", time.Now())

	s.eventBus.Publish(event.Event{
		Type: "execution.log",
		Data: map[string]interface{}{
			"execution_id": execID,
			"node_id":      nodeName,
			"node_name":    nodeName,
			"step_name":    "",
			"level":        "error",
			"message":      message,
			"output":       "",
			"timestamp":    time.Now(),
		},
	})
}

// waitEventBridgeTerminal 等待事件桥把引擎权威终态落库。
// workflow 实例完成即被 RunAsync 删除，而 execution_complete 事件先于删除入队，
// 事件桥消费后写入 success/failed/cancelled；轮询收尾跑赢事件桥时调用本方法
// 短暂等待，超时返回空串（调用方再走节点状态兜底）。
func (s *WorkflowService) waitEventBridgeTerminal(execID int64, timeout time.Duration) string {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var st string
		if err := s.db.Get(&st, "SELECT status FROM executions WHERE id = ?", execID); err == nil {
			switch st {
			case "success", "failed", "cancelled":
				return st
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return ""
}

// maxErrorMessageLen 错误摘要落库长度上限（按字符计）。
//
// 节点失败文本主要来自命令行退出码/第三方服务报错，通常一两行；但 executor
// 偶发把整段输出当作错误回传，traceback 可达数十 KB。截断避免把 executions /
// execution_nodes 两行写成巨型 TEXT，也避免 SSE 单帧超大。
const maxErrorMessageLen = 2000

// truncateErrorMessage 截断错误摘要（超限时用省略号作尾，保留带结论的前半段）。
// 按 rune 截断，不会把 UTF-8 字符切碎成乱码。
func truncateErrorMessage(msg string, limit int) string {
	if limit <= 0 {
		return msg
	}
	runes := []rune(msg)
	if len(runes) <= limit {
		return msg
	}
	return string(runes[:limit-1]) + "…"
}

// lastErrorLog 查该执行（可限定节点）最后一条 error 级日志。
// nodeID 为空时跨节点取最后一条，返回日志自身携带的 node_id（可能为空）。
// 用途：节点失败事件不带错误文本时的库侧兜底——dag 在节点失败后必推一条
// error 日志（pushErrorLog），handleLogEntry 已先行落库。
func (s *WorkflowService) lastErrorLog(execID int64, nodeID string) (string, string) {
	var row struct {
		NodeID  sql.NullString `db:"node_id"`
		Message string         `db:"message"`
	}
	query := "SELECT node_id, message FROM execution_logs WHERE execution_id = ? AND level = 'error'"
	args := []interface{}{execID}
	if nodeID != "" {
		query += " AND node_id = ?"
		args = append(args, nodeID)
	}
	query += " ORDER BY id DESC LIMIT 1"
	if err := s.db.Get(&row, query, args...); err != nil {
		return "", ""
	}
	return row.NodeID.String, strings.TrimSpace(row.Message)
}

// resolveNodeErrorMessage 取节点失败原因摘要（写入 execution_nodes.error）：
// 优先用失败事件携带的 error（adapter 从节点运行时状态/错误日志提炼），
// 缺失时回退到该节点最后一条 error 级日志。
func (s *WorkflowService) resolveNodeErrorMessage(execID int64, nodeID string, data map[string]interface{}) string {
	if data != nil {
		if v, ok := data["error"].(string); ok {
			if msg := strings.TrimSpace(v); msg != "" {
				return truncateErrorMessage(msg, maxErrorMessageLen)
			}
		}
	}
	if nodeID == "" {
		return ""
	}
	_, msg := s.lastErrorLog(execID, nodeID)
	return truncateErrorMessage(msg, maxErrorMessageLen)
}

// executionFailureSummary 汇总执行失败原因（写入 executions.error_message / error_node_id）：
// 首个失败节点（按记录顺序，即最早的失败节点）× 其错误摘要。
// 节点行内 error 由 node_complete 落库；为空时依次回退到该节点最后一条 error 日志、
// 整条执行最后一条 error 日志（executor 准备失败等无节点行的场景）。
func (s *WorkflowService) executionFailureSummary(execID int64) (nodeID, message string) {
	var row struct {
		NodeID string         `db:"node_id"`
		Error  sql.NullString `db:"error"`
	}
	err := s.db.Get(&row, `
		SELECT node_id, error FROM execution_nodes
		WHERE execution_id = ? AND status = 'failed'
		ORDER BY id LIMIT 1`, execID)
	if err == nil {
		nodeID = row.NodeID
		message = strings.TrimSpace(row.Error.String)
		if message == "" {
			_, message = s.lastErrorLog(execID, nodeID)
		}
		return nodeID, truncateErrorMessage(message, maxErrorMessageLen)
	}
	// 无 failed 节点行（如节点收尾事件丢失、executor 准备失败）：退到日志侧
	logNodeID, logMsg := s.lastErrorLog(execID, "")
	return logNodeID, truncateErrorMessage(logMsg, maxErrorMessageLen)
}

// resolveFinalStatusFromNodes 当 workflow 已被清理时，根据执行节点状态兜底判断最终结果。
// 返回（状态，首失败节点 ID，错误摘要）：节点失败原因由 executionFailureSummary 汇总，
// 供 runWorkflow 写入 executions.error_message / error_node_id。
func (s *WorkflowService) resolveFinalStatusFromNodes(execID int64) (string, string, string) {
	var nodes []model.ExecutionNode
	if err := s.db.Select(&nodes, "SELECT node_id, status FROM execution_nodes WHERE execution_id = ?", execID); err != nil {
		return "failed", "", err.Error()
	}
	if len(nodes) == 0 {
		return "failed", "", "no execution nodes found"
	}
	hasCancelled := false
	for _, n := range nodes {
		if n.Status == "failed" {
			nodeID, msg := s.executionFailureSummary(execID)
			return "failed", nodeID, msg
		}
		if n.Status == "running" || n.Status == "pending" {
			// 实例已终结但节点仍停留在进行中状态：节点收尾事件丢失
			// （如 executor 准备失败未触发 node-failed），属异常终止而非成功
			nodeID, msg := s.executionFailureSummary(execID)
			if msg == "" {
				msg = fmt.Sprintf("node %q was still %s when the workflow ended", n.NodeID, n.Status)
			}
			return "failed", nodeID, msg
		}
		if n.Status == "cancelled" {
			hasCancelled = true
		}
	}
	if hasCancelled {
		return "cancelled", "", ""
	}
	return "success", "", ""
}

// executionListColumns 是执行列表接口返回的列集合（刻意不含 metadata_json 与 runtime_yaml）。
//
// executions.metadata_json 存着整跑所有节点的输出（transcript 类节点可达几十 MB），
// runtime_yaml 是整份执行快照；两者都只在「选中某次执行」（详情接口）时用得上，
// 随列表下发会让每次翻页都把几十 MB JSON 传一遍（前端还得逐条 JSON.parse）。
// 列表侧实际只消费 id / status / trigger / 时间 / 时长 / 错误信息。
const executionListColumns = `id, workflow_id, status, trigger, started_at, completed_at,
	duration_ms, result, error_message, error_node_id, created_at`

// ListExecutions 获取执行历史
func (s *WorkflowService) ListExecutions(workflowID int64, status string, page, pageSize int) (*model.PaginatedResponse, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}

	var conditions []string
	var args []interface{}

	if workflowID > 0 {
		conditions = append(conditions, "workflow_id = ?")
		args = append(args, workflowID)
	}
	if status != "" {
		conditions = append(conditions, "status = ?")
		args = append(args, status)
	}

	whereClause := ""
	if len(conditions) > 0 {
		whereClause = "WHERE " + strings.Join(conditions, " AND ")
	}

	var total int
	if err := s.db.Get(&total, "SELECT COUNT(*) FROM executions "+whereClause, args...); err != nil {
		return nil, fmt.Errorf("failed to count executions: %w", err)
	}

	query := "SELECT " + executionListColumns + " FROM executions " + whereClause + " ORDER BY created_at DESC LIMIT ? OFFSET ?"
	args = append(args, pageSize, (page-1)*pageSize)

	var executions []model.Execution
	if err := s.db.Select(&executions, query, args...); err != nil {
		return nil, fmt.Errorf("failed to list executions: %w", err)
	}

	return &model.PaginatedResponse{
		Items:    executions,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

// GetExecution 获取执行详情
func (s *WorkflowService) GetExecution(id int64) (*model.Execution, error) {
	var exec model.Execution
	if err := s.db.Get(&exec, "SELECT * FROM executions WHERE id = ?", id); err != nil {
		if err == sql.ErrNoRows {
			return nil, fmt.Errorf("execution not found")
		}
		return nil, fmt.Errorf("failed to get execution: %w", err)
	}
	return &exec, nil
}

// GetExecutionLogs 获取执行日志
// order 支持 asc/desc（默认 asc），desc 用于前端「取最后 N 条 + 向上懒加载更旧日志」。
// 排序按 id（自增主键，与写入顺序严格一致），避免同毫秒 timestamp 导致分页错位。
// nodeID 同时匹配 node_id 与 node_name（节点包可能把展示名写入 node_name）。
// search 对 message 做 LIKE 模糊匹配，让搜索覆盖未加载的旧日志。
func (s *WorkflowService) GetExecutionLogs(id int64, nodeID, level, search, order string, limit, offset int) (map[string]interface{}, error) {
	if limit < 1 || limit > 1000 {
		limit = 100
	}

	var conditions []string
	var args []interface{}

	conditions = append(conditions, "execution_id = ?")
	args = append(args, id)

	if nodeID != "" {
		conditions = append(conditions, "(node_id = ? OR node_name = ?)")
		args = append(args, nodeID, nodeID)
	}
	if level != "" {
		conditions = append(conditions, "level = ?")
		args = append(args, level)
	}
	if search != "" {
		conditions = append(conditions, "message LIKE ?")
		args = append(args, "%"+search+"%")
	}

	whereClause := "WHERE " + strings.Join(conditions, " AND ")

	var total int
	if err := s.db.Get(&total, "SELECT COUNT(*) FROM execution_logs "+whereClause, args...); err != nil {
		return nil, fmt.Errorf("failed to count logs: %w", err)
	}

	sortOrder := "ASC"
	if strings.EqualFold(order, "desc") {
		sortOrder = "DESC"
	}
	query := "SELECT * FROM execution_logs " + whereClause + " ORDER BY id " + sortOrder + " LIMIT ? OFFSET ?"
	args = append(args, limit, offset)

	var logs []model.ExecutionLog
	if err := s.db.Select(&logs, query, args...); err != nil {
		return nil, fmt.Errorf("failed to get logs: %w", err)
	}

	return map[string]interface{}{
		"items":  logs,
		"total":  total,
		"limit":  limit,
		"offset": offset,
	}, nil
}

// GetAllExecutionLogs 获取执行的全部日志（用于导出）
func (s *WorkflowService) GetAllExecutionLogs(executionID int64) ([]model.ExecutionLog, error) {
	var logs []model.ExecutionLog
	if err := s.db.Select(&logs,
		"SELECT * FROM execution_logs WHERE execution_id = ? ORDER BY timestamp ASC", executionID); err != nil {
		return nil, fmt.Errorf("failed to get logs: %w", err)
	}
	return logs, nil
}

// RecentExecutionLogs 返回执行日志内存环形缓冲区中的最近条目（SSE 重连回放用）。
func (s *WorkflowService) RecentExecutionLogs(executionID int64) []map[string]interface{} {
	return s.logRing.Recent(executionID)
}

// SubscribeEvents 订阅事件
func (s *WorkflowService) SubscribeEvents() chan event.Event {
	ch, _ := s.eventBus.Subscribe()
	return ch
}

// previewSource 节点预览帧来源（推理服务 HTTP 端点），由 FLOWX_PREVIEW 标记更新。
// 帧内容带短缓存：多个前端轮询/刷新时不至于压垮推理服务
type previewSource struct {
	url       string
	token     string
	base      string // 推理服务基地址（marker 显式上报；供 interrupt / op-replay 用）
	jobID     string // 节点上报的不透明任务标识（FLOWX_PREVIEW marker 显式上报；语义由节点生态自定，widget 可用于构造第三方服务动作路径）
	progress  float64
	updatedAt time.Time
}

// previewSourceTTL 来源映射过期（执行结束后的清扫兜底）
const previewSourceTTL = 2 * time.Hour

// UnsubscribeEvents 取消订阅事件
func (s *WorkflowService) UnsubscribeEvents(ch chan event.Event) {
	s.eventBus.Unsubscribe(ch)
}

// ---------- 通用第三方服务代理（节点生态无关） ----------
//
// 设计原则：Studio 不认识任何具体节点生态的 API（不知道什么是 job/op/image/model）。
// 第三方服务的 API 路径与语义由节点包的 widget 自持；Studio 只提供两种转发通道：
//   1. ServiceProxy    设计期：base 由调用方显式给定（需 Studio 认证）
//   2. NodeServiceProxy 运行期：base 只允许取节点执行时记录的连接值（防 SSRF）

// ErrNoNodeConnection 节点无记录的第三方服务连接（未执行过 / 未上报过 preview 标记
// 且执行 metadata 里也没有 service_url 参数）
var ErrNoNodeConnection = fmt.Errorf("no service connection recorded for node")

// ErrProxyBadRequest 代理请求参数非法（path 带 scheme/相对路径/方法白名单外/
// service_url 缺失）——调用方输入问题，映射 HTTP 400 而非 502
var ErrProxyBadRequest = fmt.Errorf("invalid proxy request")

// proxyRequest 向第三方服务转发一个请求并透传响应（字节流 + Content-Type + 状态码）。
// path 必须以 / 开头且不得含 scheme（禁止借 path 覆盖 base 逃逸到任意地址）。
func proxyRequest(base, tok, method, path string, body []byte, timeout time.Duration) ([]byte, string, int, error) {
	base = strings.TrimRight(base, "/")
	if base == "" {
		return nil, "", 0, fmt.Errorf("%w: service_url is required", ErrProxyBadRequest)
	}
	if !strings.HasPrefix(path, "/") || strings.Contains(path, "://") {
		return nil, "", 0, fmt.Errorf("%w: path must be an absolute path on the service (no scheme)", ErrProxyBadRequest)
	}
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch:
	default:
		return nil, "", 0, fmt.Errorf("%w: unsupported method %q", ErrProxyBadRequest, method)
	}
	var rdr io.Reader
	if len(body) > 0 {
		rdr = strings.NewReader(string(body))
	}
	req, err := http.NewRequest(method, base+path, rdr)
	if err != nil {
		return nil, "", 0, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", 0, fmt.Errorf("service request failed: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, "", 0, err
	}
	mime := resp.Header.Get("Content-Type")
	return data, mime, resp.StatusCode, nil
}

// ServiceProxy 设计期通用代理：转发到调用方显式指定的第三方服务
// （POST /service-proxy）。Studio 认证后的开放转发，信任级别同管理端本身。
func (s *WorkflowService) ServiceProxy(base, tok, method, path string, body []byte, timeout time.Duration) ([]byte, string, int, error) {
	if timeout <= 0 || timeout > 300*time.Second {
		timeout = 120 * time.Second
	}
	return proxyRequest(base, tok, method, path, body, timeout)
}

// NodeServiceProxy 运行期节点级代理：base/token 只允许取该节点执行时记录的连接值
// （preview 标记上报的 base/token，或执行 metadata 的 params.service_url/service_token
// 约定），调用方只能自由选择 path/method/body——不可借此访问任意地址（防 SSRF）。
// 供节点 widget 运行期调用其第三方服务（取资源、发动作等），路径语义由 widget 自持。
func (s *WorkflowService) NodeServiceProxy(execID int64, nodeID, method, path string, body []byte) ([]byte, string, int, error) {
	base, tok, _ := s.nodeConnectionOf(execID, nodeID)
	if base == "" {
		return nil, "", 0, ErrNoNodeConnection
	}
	return proxyRequest(base, tok, method, path, body, 120*time.Second)
}

// interruptRemoteJobs 取消执行时，向所有运行中、且建立过第三方（推理）服务连接的
// 节点转发中断（POST /interrupt）。节点是与第三方服务交互的主体，凡“可取消”的
// 后台任务都在此收口；与具体流水线/节点类型无关，任何执行都适用。
//
// 设计取舍：
//   - 只按节点执行时上报的任务标识（job_id）定向取消。标识缺失时**不**发空载荷——
//     第三方服务的 {} 语义是“取消该服务上全部 running/pending 任务”，会误伤同服务
//     上其他执行的任务；此时依赖节点进程侧的优雅退出（见 flowx_client 的信号处理）。
//   - 失败仅记日志：远程中断失败不应阻塞执行终止本身。
func (s *WorkflowService) interruptRemoteJobs(execID int64) {
	rows, err := s.db.Query("SELECT node_id FROM execution_nodes WHERE execution_id = ? AND status = 'running'", execID)
	if err != nil {
		return
	}
	var nodeIDs []string
	for rows.Next() {
		var nodeID string
		if rows.Scan(&nodeID) == nil {
			nodeIDs = append(nodeIDs, nodeID)
		}
	}
	_ = rows.Close()

	for _, nodeID := range nodeIDs {
		base, tok, jobID := s.nodeConnectionOf(execID, nodeID)
		if base == "" {
			continue
		}
		if jobID == "" {
			log.Printf("[cancel] exec=%d node=%s: 未上报任务标识，跳过定向中断（依赖节点进程优雅退出）", execID, nodeID)
			continue
		}
		body, _ := json.Marshal(map[string]string{"job_id": jobID})
		detail := fmt.Sprintf("exec=%d node=%s job=%s", execID, nodeID, jobID)
		_, _, status, err := proxyRequest(base, tok, http.MethodPost, "/interrupt", body, 30*time.Second)
		if err != nil || status < 200 || status >= 300 {
			log.Printf("[cancel] exec=%d node=%s: 远程中断失败 base=%s status=%d err=%v", execID, nodeID, base, status, err)
			s.auditRecord("cancel_remote_job_failed", fmt.Sprintf("%d", execID), detail+fmt.Sprintf("err=%v status=%d", err, status))
			continue
		}
		log.Printf("[cancel] exec=%d node=%s: 已转发远程中断 job=%s", execID, nodeID, jobID)
		s.auditRecord("cancel_remote_job", fmt.Sprintf("%d", execID), detail)
	}
}

// nodeConnectionOf 查节点执行时记录的第三方服务连接（base/token/jobID）：
// preview 标记上报值优先，base 缺失时从执行 metadata 的
// params.service_url/service_token 参数约定兜底（节点未上报过 preview 标记时
// 节点级代理仍可用——只要它执行时带着这两个参数跑过）。
func (s *WorkflowService) nodeConnectionOf(execID int64, nodeID string) (base, tok, jobID string) {
	key := fmt.Sprintf("%d/%s", execID, nodeID)
	s.previewMu.Lock()
	if src := s.previewSrcs[key]; src != nil {
		base, tok, jobID = src.base, src.token, src.jobID
	}
	s.previewMu.Unlock()
	if base != "" {
		return
	}
	exec, err := s.GetExecution(execID)
	if err != nil || exec == nil || exec.MetadataJSON == nil {
		return
	}
	var snap map[string]interface{}
	if json.Unmarshal([]byte(*exec.MetadataJSON), &snap) != nil {
		return
	}
	params, _ := snap["params"].(map[string]interface{})
	if v, ok := params["service_url"].(string); ok {
		base = strings.TrimRight(v, "/")
	}
	if tok == "" {
		if v, ok := params["service_token"].(string); ok {
			tok = v
		}
	}
	return
}

// GetExecutionNodes 获取执行节点状态
func (s *WorkflowService) GetExecutionNodes(executionID int64) ([]model.ExecutionNode, error) {
	var nodes []model.ExecutionNode
	if err := s.db.Select(&nodes, "SELECT * FROM execution_nodes WHERE execution_id = ? ORDER BY id", executionID); err != nil {
		return nil, fmt.Errorf("failed to get execution nodes: %w", err)
	}
	return nodes, nil
}

// handleLogEntry 持久化运行时日志
func (s *WorkflowService) handleLogEntry(entry logger.Entry) {
	execIDStr := strings.TrimPrefix(entry.Workflow, "exec-")
	execID, err := strconv.ParseInt(execIDStr, 10, 64)
	if err != nil || execID <= 0 {
		return
	}

	// FLOWX_MEDIA / FLOWX_PREVIEW 标记行：剥离出日志管道（不落库、不进 execution.log 事件），
	// 转给媒体物化通道：更新来源注册表 + 物化落盘 + 广播轻量 node_preview 事件。
	// 逐行扫描而非整 entry 前缀匹配：断流补齐的尾部是多行合在一个 entry 里回调的，
	// 首行是标记时整段（含进度/traceback/输出块等普通行）会被误吞（exec 767 事故）。
	if rest, markers := splitMediaMarkers(entry.Message); len(markers) > 0 {
		for _, m := range markers {
			if v, err := parseMediaMarker(m); err == nil {
				s.handleMediaMarker(execID, entry.Node, v)
			}
		}
		if rest == "" {
			return
		}
		entry.Message = rest
		if outRest, outMarkers := splitMediaMarkers(entry.Output); len(outMarkers) > 0 {
			entry.Output = outRest
		}
	}

	ts := entry.Timestamp
	if ts.IsZero() {
		ts = time.Now()
	}

	_, _ = s.db.Exec(`
		INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, execID, entry.Node, entry.Node, entry.Step, strings.ToLower(string(entry.Level)), entry.Message, entry.Output, ts)

	logData := map[string]interface{}{
		"execution_id": execID,
		"node_id":      entry.Node,
		"node_name":    entry.Node,
		"step_name":    entry.Step,
		"level":        strings.ToLower(string(entry.Level)),
		"message":      entry.Message,
		"output":       entry.Output,
		"timestamp":    ts,
	}
	s.logRing.Append(execID, logData)
	s.eventBus.Publish(event.Event{
		Type: "execution.log",
		Data: logData,
	})
}

// persistRuntimeEvent 持久化运行时事件并转发到事件总线
func (s *WorkflowService) persistRuntimeEvent(evt runtime.ExecutionEvent) {
	fmt.Printf("[debug] persist type=%s exec=%d\n", evt.Type, evt.ExecutionID)
	data := map[string]interface{}{
		"type":         evt.Type,
		"execution_id": evt.ExecutionID,
	}
	if evt.NodeID != "" {
		data["node_id"] = evt.NodeID
	}
	if evt.NodeName != "" {
		data["node_name"] = evt.NodeName
	}
	if evt.Status != "" {
		data["status"] = evt.Status
	}
	if evt.DurationMs > 0 {
		data["duration_ms"] = evt.DurationMs
	}
	for k, v := range evt.Data {
		data[k] = v
	}

	switch evt.Type {
	case "execution_start":
		// 兼容续跑（ContinueExecution）：状态回到 running、清空完成时间与
		// 上一轮的错误结论（重跑后旧错误不得残留；新结果终结时再写入）
		_, _ = s.db.Exec("UPDATE executions SET status = ?, started_at = ?, completed_at = NULL, error_message = NULL, error_node_id = NULL WHERE id = ?",
			"running", time.Now(), evt.ExecutionID)
		if params, ok := evt.Data["params"].(map[string]interface{}); ok {
			s.setExecutionMetadata(evt.ExecutionID, "running", "", params, nil, "")
		}
	case "node_start":
		nodeName := evt.NodeName
		if nodeName == "" {
			nodeName = evt.NodeID
		}
		started := evt.Timestamp
		if started.IsZero() {
			started = time.Now()
		}
		_, _ = s.db.Exec(`
			INSERT INTO execution_nodes (execution_id, node_id, node_name, status, started_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(execution_id, node_id) DO UPDATE SET
				status = excluded.status,
				started_at = excluded.started_at,
				completed_at = NULL,
				duration_ms = NULL,
				error = NULL
		`, evt.ExecutionID, evt.NodeID, nodeName, "running", started)
	case "node_complete":
		status := evt.Status
		if status == "" {
			status = "success"
		}
		// 失败原因摘要：事件里由 adapter 从节点运行时状态/错误日志提炼；
		// 缺失（旧引擎/旧 adapter 事件）时回退查该节点最后一条 error 日志。
		// 只对 failed 取，success/cancelled 一律不写错误
		nodeErr := ""
		if status == "failed" {
			nodeErr = s.resolveNodeErrorMessage(evt.ExecutionID, evt.NodeID, evt.Data)
			if nodeErr != "" {
				// SSE 下游（画布实时失败提示）也从同一事件拿文本
				data["error"] = nodeErr
			}
		}
		// 用事件产生时刻（而非消费时刻）计算耗时，事件桥积压时不会虚高
		completed := evt.Timestamp
		if completed.IsZero() {
			completed = time.Now()
		}
		// started_at 可能为空（异常/旧数据，或未经 node_start 的收尾事件）：
		// 用 NullTime 读取，行存在就照常收尾（耗时缺省 0），不能因此丢掉失败原因
		var startedAt sql.NullTime
		if err := s.db.Get(&startedAt,
			"SELECT started_at FROM execution_nodes WHERE execution_id = ? AND node_id = ?",
			evt.ExecutionID, evt.NodeID); err == nil {
			duration := 0
			if startedAt.Valid {
				duration = int(completed.Sub(startedAt.Time).Milliseconds())
			}
			// 仅当存在进行中的运行记录时才收尾：循环图后续迭代中，上游已终结节点
			// 被跳过时会再次触发 node_complete（无对应 node_start），不能覆盖首轮耗时
			_, _ = s.db.Exec(`
				UPDATE execution_nodes
				SET status = ?, completed_at = ?, duration_ms = ?, error = NULLIF(?, '')
				WHERE execution_id = ? AND node_id = ? AND status = 'running'
			`, status, completed, duration, nodeErr, evt.ExecutionID, evt.NodeID)
		} else if nodeErr != "" {
			// 无 node_start 行（异常/旧数据）：失败原因仍要有落点
			_, _ = s.db.Exec(`
				INSERT INTO execution_nodes (execution_id, node_id, node_name, status, completed_at, error)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(execution_id, node_id) DO UPDATE SET
					status = excluded.status,
					completed_at = excluded.completed_at,
					error = excluded.error
			`, evt.ExecutionID, evt.NodeID, evt.NodeID, status, completed, nodeErr)
		}
		// 节点输出（adapter 在 node_complete 事件的 Data.outputs 携带）增量合并进
		// 执行 metadata：运行中途选中该执行 / 暂停时也能看到已完成节点的输出，
		// 不必等 execution_complete 一次性下发
		if outputs, ok := evt.Data["outputs"].(map[string]interface{}); ok && len(outputs) > 0 && evt.NodeID != "" {
			prefixed := make(map[string]interface{}, len(outputs))
			for k, v := range outputs {
				prefixed[evt.NodeID+"."+k] = v
			}
			s.setExecutionMetadata(evt.ExecutionID, "", "", nil, prefixed, "")
		}
	case "execution_paused":
		// 层边界暂停生效：状态落库为 paused，completed_at 保持不变（执行未结束）
		_, _ = s.db.Exec("UPDATE executions SET status = ? WHERE id = ?", "paused", evt.ExecutionID)
		s.setExecutionMetadata(evt.ExecutionID, "paused", "", nil, nil, "")
	case "execution_resumed":
		_, _ = s.db.Exec("UPDATE executions SET status = ? WHERE id = ?", "running", evt.ExecutionID)
		s.setExecutionMetadata(evt.ExecutionID, "running", "", nil, nil, "")
	case "execution_complete":
		// dag 库返回大写状态（SUCCESS/FAILED/CANCELLED），入库前统一归一化为小写，
		// 与轮询收尾路径（runWorkflowAsync）及前端状态映射保持一致
		status := strings.ToLower(evt.Status)
		if status == "" {
			status = "success"
		}
		// 尊重 CancelExecution 先行落库的 cancelled（与 runWorkflowAsync 收尾同一口径）：
		// 取消时节点以 SIGTERM(143) 退出，dag 会把整跑报成 FAILED——若此处直接写库，
		// 用户显式取消的执行会显示为"失败"（红灯），且与节点行的 cancelled 自相矛盾。
		var dbStatus string
		if err := s.db.Get(&dbStatus, "SELECT status FROM executions WHERE id = ?", evt.ExecutionID); err == nil && dbStatus == "cancelled" {
			status = "cancelled"
		}
		var startedAt *time.Time
		if err := s.db.Get(&startedAt, "SELECT started_at FROM executions WHERE id = ?", evt.ExecutionID); err == nil && startedAt != nil {
			duration := int(time.Since(*startedAt).Milliseconds())
			_, _ = s.db.Exec("UPDATE executions SET status = ?, completed_at = ?, duration_ms = ? WHERE id = ?",
				status, time.Now(), duration, evt.ExecutionID)
		} else {
			_, _ = s.db.Exec("UPDATE executions SET status = ?, completed_at = ? WHERE id = ?",
				status, time.Now(), evt.ExecutionID)
		}
		// 失败可解释（ux B-2）：引擎只报终态，失败原因要在节点行/日志里汇总。
		// 仅 failed 写入 error_message / error_node_id（首失败节点）；success/cancelled
		// 不写错误，只清理旧值（续跑成功后不得残留上一轮的错误）。
		errorMsg, errorNodeID := "", ""
		if status == "failed" {
			errorNodeID, errorMsg = s.executionFailureSummary(evt.ExecutionID)
			data["error"] = errorMsg
			data["error_node_id"] = errorNodeID
		}
		_, _ = s.db.Exec("UPDATE executions SET error_message = NULLIF(?, ''), error_node_id = NULLIF(?, '') WHERE id = ?",
			errorMsg, errorNodeID, evt.ExecutionID)
		params, _ := evt.Data["params"].(map[string]interface{})
		metadata, _ := evt.Data["metadata"].(map[string]interface{})
		s.setExecutionMetadata(evt.ExecutionID, strings.ToLower(status), "", params, metadata, errorMsg)
		delete(s.metaCache, evt.ExecutionID)
		// 引擎已报终态：本次执行的日志回放缓存一并回收（与 runWorkflow 的
		// defer 幂等，先到先清）；此后历史日志走 DB 查询。
		s.logRing.Remove(evt.ExecutionID)
	}

	s.eventBus.Publish(event.Event{
		Type: evt.Type,
		Data: data,
	})
}

// setExecutionMetadata 保存运行时元数据快照
func (s *WorkflowService) setExecutionMetadata(execID int64, status, trigger string, params, runtimeMetadata map[string]interface{}, errStr string) {
	s.metaMu.Lock()
	defer s.metaMu.Unlock()

	cache, ok := s.metaCache[execID]
	if !ok {
		cache = make(map[string]interface{})
		// 以 DB 中已有快照为合并基础：execution_complete 事件（携带 params 与
		// 节点输出 metadata）由异步事件桥处理并删除缓存，runWorkflow 的收尾
		// 写入若落在其后，不能直接以空快照覆盖 DB（会丢失节点输出）。
		var existing sql.NullString
		if err := s.db.Get(&existing, "SELECT metadata_json FROM executions WHERE id = ?", execID); err == nil && existing.Valid && existing.String != "" {
			_ = json.Unmarshal([]byte(existing.String), &cache)
		}
		s.metaCache[execID] = cache
	}
	if status != "" {
		cache["status"] = status
	}
	if trigger != "" {
		cache["trigger"] = trigger
	}
	if errStr != "" {
		cache["error"] = errStr
	}
	if params != nil {
		cache["params"] = params
	}
	if runtimeMetadata != nil {
		// 合并而非整体替换：node_complete 会按节点增量上报输出（<nodeID>.<field>），
		// execution_complete 携带的全量快照是超集，合并语义两种场景都安全
		existing, _ := cache["metadata"].(map[string]interface{})
		if existing == nil {
			existing = make(map[string]interface{}, len(runtimeMetadata))
			cache["metadata"] = existing
		}
		for k, v := range runtimeMetadata {
			existing[k] = v
		}
	}

	metadataJSON, _ := json.Marshal(cache)
	_, _ = s.db.Exec("UPDATE executions SET metadata_json = ? WHERE id = ?", string(metadataJSON), execID)
}

// StartEventBridge 将 FlowX Runtime 事件转发到事件总线
func (s *WorkflowService) StartEventBridge(ctx context.Context) {
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case evt, ok := <-s.runtime.GetEvents():
				if !ok {
					return
				}
				s.persistRuntimeEvent(evt)
			}
		}
	}()
}
