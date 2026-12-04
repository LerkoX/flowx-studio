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
	"sort"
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
	"gopkg.in/yaml.v3"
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
	// yamlSnapshots yaml 快照服务（workflow 模板 / execution 运行时快照版本链）。
	// nil 时（旧测试的字面量构造）所有埋点静默跳过不 panic
	snapshots *SnapshotService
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
		snapshots:   NewSnapshotService(database),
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

// persistRuntimeSnapshot 将快照 YAML 写入 executions.runtime_yaml（仅持久化，
// 不带快照版本埋点——版本来源由各调用方标注）
func (s *WorkflowService) persistRuntimeSnapshot(execID int64, snapshotYAML string) {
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

// saveRuntimeSnapshot 执行完成（WorkflowFinish）与暂停（WorkflowPaused）的统一
// 导出回调：持久化 + 快照版本埋点（source=finish）。同内容与 run 时的初始版本
// 被 sha256 去重吞掉；PauseExecution 的立即导出同样走本函数
func (s *WorkflowService) saveRuntimeSnapshot(execID int64, snapshotYAML string) {
	s.persistRuntimeSnapshot(execID, snapshotYAML)
	s.recordExecutionSnapshot(execID, snapshotYAML, "finish", "")
}

// SetAudit 注入审计服务（可选）；审计写入失败不影响主流程
func (s *WorkflowService) SetAudit(a *AuditService) {
	s.audit = a
}

// SetSnapshots 注入快照服务（可选，构造时已默认装配）；传 nil 可关闭快照埋点。
// 生产装配在 NewWorkflowService 内自建（SnapshotService 只依赖 db），
// cmd 侧无需额外接线；此方法供测试覆盖/禁用。
func (s *WorkflowService) SetSnapshots(svc *SnapshotService) {
	s.snapshots = svc
}

// Snapshots 返回快照服务（未装配时 nil）
func (s *WorkflowService) Snapshots() *SnapshotService {
	return s.snapshots
}

// recordExecutionSnapshot execution 侧快照埋点的统一入口：剥离 runtime 段后
// 追加版本（单语句自提交）。快照是异步/事件回调里的旁路写入，失败仅记日志，
// 不阻断执行主流程。
func (s *WorkflowService) recordExecutionSnapshot(execID int64, snapshotYAML, source, note string) {
	if s.snapshots == nil || snapshotYAML == "" {
		return
	}
	stripped := runtime.StripRuntimeSections(snapshotYAML)
	if _, err := s.snapshots.Record(nil, "execution", execID, stripped, source, note); err != nil {
		log.Printf("[snapshot] record execution %d failed: %v", execID, err)
	}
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

	// INSERT 与首版快照同事务：同成功同失败，不会出现「有 workflow 无快照」的中间态
	tx, err := s.db.Beginx()
	if err != nil {
		return nil, fmt.Errorf("failed to begin transaction: %w", err)
	}
	result, err := tx.Exec(`
		INSERT INTO workflows (name, description, intent, yaml_config, status)
		VALUES (?, ?, ?, ?, ?)
	`, req.Name, req.Description, req.Intent, req.YAMLConfig, req.Status)
	if err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("failed to create workflow: %w", err)
	}

	id, _ := result.LastInsertId()
	if s.snapshots != nil {
		if _, err := s.snapshots.Record(tx, "workflow", id, req.YAMLConfig, "create", ""); err != nil {
			tx.Rollback()
			return nil, fmt.Errorf("failed to record snapshot: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("failed to create workflow: %w", err)
	}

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

// Update 更新工作流（source=edit：画布参数写回 / Param 面板 / workflow update）
func (s *WorkflowService) Update(id int64, req *model.Workflow) error {
	_, err := s.applyWorkflowUpdate(id, req, "edit", "")
	return err
}

// applyWorkflowUpdate 更新工作流的共享实现：Update 与快照撤回（restore）都走这条
// 路径，仅 source（快照来源标记）与 note 不同——restore 不经过公开 Update 事后改
// source，保证快照版本链的来源语义准确。
// 返回 deduped=true 表示内容与最新快照相同、未产生新版本。
func (s *WorkflowService) applyWorkflowUpdate(id int64, req *model.Workflow, source, note string) (deduped bool, err error) {
	if err := s.validator.ValidateWorkflow(req); err != nil {
		return false, fmt.Errorf("validation failed: %w", err)
	}

	// 乐观锁：客户端声明了编辑基线（baseRevision）时必须与当前内容版本一致，
	// 否则拒绝（防陈旧客户端整量覆盖他端最新修改）；未声明则兼容旧行为直接写。
	// 仍在事务外先做，行为不变
	if req.BaseRevision != "" {
		cur, err := s.Get(id)
		if err != nil {
			return false, err
		}
		if ComputeRevision(cur) != req.BaseRevision {
			return false, fmt.Errorf("%w (id=%d)", ErrWorkflowConflict, id)
		}
	}

	// UPDATE 与快照追加同事务：yaml 写入与版本记录同成功同失败
	tx, err := s.db.Beginx()
	if err != nil {
		return false, fmt.Errorf("failed to begin transaction: %w", err)
	}
	if _, err := tx.Exec(`
		UPDATE workflows SET
			name = ?, description = ?, intent = ?, yaml_config = ?, status = ?,
			updated_at = CURRENT_TIMESTAMP
		WHERE id = ?
	`, req.Name, req.Description, req.Intent, req.YAMLConfig, req.Status, id); err != nil {
		tx.Rollback()
		return false, fmt.Errorf("failed to update workflow: %w", err)
	}
	if s.snapshots != nil {
		inserted, err := s.snapshots.Record(tx, "workflow", id, req.YAMLConfig, source, note)
		if err != nil {
			tx.Rollback()
			return false, fmt.Errorf("failed to record snapshot: %w", err)
		}
		deduped = !inserted
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("failed to update workflow: %w", err)
	}

	req.ID = id
	s.auditRecord("update_workflow", fmt.Sprintf("%d", id), "name="+req.Name)
	s.eventBus.Publish(event.Event{
		Type: "workflow.updated",
		Data: req,
	})

	return deduped, nil
}

// Delete 删除工作流（同事务级联清理该 workflow 的 yaml 快照；
// executions 从不删除，无需处理其快照）
func (s *WorkflowService) Delete(id int64) error {
	tx, err := s.db.Beginx()
	if err != nil {
		return fmt.Errorf("failed to begin transaction: %w", err)
	}
	if _, err := tx.Exec("DELETE FROM workflows WHERE id = ?", id); err != nil {
		tx.Rollback()
		return fmt.Errorf("failed to delete workflow: %w", err)
	}
	if s.snapshots != nil {
		if _, err := tx.Exec("DELETE FROM workflow_yaml_snapshots WHERE object_type = 'workflow' AND object_id = ?", id); err != nil {
			tx.Rollback()
			return fmt.Errorf("failed to delete workflow snapshots: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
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
	if err := s.updateExecutionGraph(execID, yamlContent, "continue"); err != nil {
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
	if err := s.updateExecutionGraph(execID, yamlContent, "edit"); err != nil {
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
	return s.ResetExecutionFromNodes(execID, []string{nodeID})
}

// ResetExecutionFromNodes 把多个节点及其全部下游重置为未执行态（不运行）：
// 对每个 nodeID 独立 DFS 收集「该节点+后续」，合并去重（并集去重）——
// 交叉下游（如 TrLoad 与 TeLoad 都指向 PipeT2I）只重置一次。
// 单节点列表等价于原 ResetExecutionFromNode。
func (s *WorkflowService) ResetExecutionFromNodes(execID int64, nodeIDs []string) ([]string, error) {
	if len(nodeIDs) == 0 {
		return nil, fmt.Errorf("node ids are required")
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
	reset, err := s.runtime.ResetFromNodes(context.Background(), execID, nodeIDs)
	if err != nil {
		return nil, err
	}

	// 快照持久化：节点运行时状态已清，下次 LoadExecution/前端回放即未执行态。
	// 版本埋点 source=reset：reset 本身不改图结构，剥离 runtime 段后与上一版
	// 同内容，通常被 sha256 去重吞掉
	if snapshot, err := s.runtime.ExportExecutionConfig(execID); err == nil && snapshot != "" {
		s.persistRuntimeSnapshot(execID, snapshot)
		s.recordExecutionSnapshot(execID, snapshot, "reset", "")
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
	s.auditRecord("reset_execution_from_nodes", fmt.Sprintf("%d", execID),
		fmt.Sprintf("nodes=%v reset=%d", nodeIDs, len(reset)))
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

// ---------- YAML 快照撤回（restore） ----------

// ErrExecutionRunning 执行处于 running/pending/paused 状态，拒绝快照撤回
var ErrExecutionRunning = fmt.Errorf("execution is running, restore rejected")

// WorkflowRestoreResult workflow 快照撤回结果
//
//	ID：workflow id；Revision：本次 restore 产生的新版本号（去重时为 0）
type WorkflowRestoreResult struct {
	ID       int64 `json:"id"`
	Restored bool  `json:"restored"`
	Deduped  bool  `json:"deduped"`
	Revision int64 `json:"revision"`
}

// RestoreWorkflowSnapshot 把 workflow 的 yamlConfig 撤回到指定快照版本。
// append-only：撤回 = 追加一条 source=restore 的新版本（不物理回滚版本链，
// "撤回的撤回"天然成立）；其余字段（name/description 等）维持当前值。
// BaseRevision 用当前 revision 走既有乐观锁：并发编辑时 restore 得到 409
// 而不是静默覆盖。目标内容与当前一致时去重（不产生新版本，deduped=true）。
// 旧 YAML 不满足当前校验规则时 restore 失败（与手工粘贴旧 YAML 同语义）。
func (s *WorkflowService) RestoreWorkflowSnapshot(workflowID int64, revision int64, note string) (*WorkflowRestoreResult, error) {
	if s.snapshots == nil {
		return nil, fmt.Errorf("snapshot service not initialized")
	}
	wf, err := s.Get(workflowID)
	if err != nil {
		return nil, err
	}
	target, err := s.snapshots.Get("workflow", workflowID, revision)
	if err != nil {
		return nil, err
	}
	if note == "" {
		note = fmt.Sprintf("restored from rev %d", revision)
	}
	req := &model.Workflow{
		Name:         wf.Name,
		Description:  wf.Description,
		Intent:       wf.Intent,
		Status:       wf.Status,
		YAMLConfig:   target.YAMLContent,
		BaseRevision: wf.Revision,
	}
	deduped, err := s.applyWorkflowUpdate(workflowID, req, "restore", note)
	if err != nil {
		return nil, err
	}
	result := &WorkflowRestoreResult{ID: workflowID, Restored: true, Deduped: deduped}
	if !deduped {
		latest, err := s.snapshots.Latest("workflow", workflowID)
		if err != nil {
			return nil, err
		}
		result.Revision = latest.Revision
	}
	s.auditRecord("restore_workflow_snapshot", fmt.Sprintf("%d", workflowID),
		fmt.Sprintf("revision=%d new_revision=%d deduped=%v", revision, result.Revision, deduped))
	return result, nil
}

// RestoreExecutionResult execution 快照撤回结果
type RestoreExecutionResult struct {
	ResetNodes []string `json:"resetNodes"` // 被重置的节点（BFS 序并集）
	Revision   int64    `json:"revision"`   // 本次 restore 产生的新版本号；去重时为 0
	Deduped    bool     `json:"deduped"`
}

// RestoreExecutionSnapshot 把执行实例的运行时快照撤回到指定版本（两步法）：
// ① 快照写回目标版本；② 变更节点及其下游用既有 ResetFromNode 重置。
// running/pending/paused 的执行拒绝（ErrExecutionRunning → HTTP 409）。
// 步骤顺序不可换：先重置（引擎才允许修改这些节点）再 UpdateExecutionConfig 写回目标图。
// 失败安全性：重置/写回只动内存实例（下次 LoadExecution 自动从 DB 重建，无残留），
// 持久化阶段一个事务原子生效——任何一步失败 DB 都停在 restore 前状态。
func (s *WorkflowService) RestoreExecutionSnapshot(execID int64, revision int64, nodeOverride, note string) (*RestoreExecutionResult, error) {
	if s.snapshots == nil {
		return nil, fmt.Errorf("snapshot service not initialized")
	}
	exec, err := s.GetExecution(execID)
	if err != nil {
		return nil, err
	}
	// 状态闸门：仅终态可撤回
	switch exec.Status {
	case "running", "pending", "paused":
		return nil, fmt.Errorf("%w (execution %d is %s; paused executions use resume)", ErrExecutionRunning, execID, exec.Status)
	}
	if exec.RuntimeYAML == nil || *exec.RuntimeYAML == "" {
		return nil, fmt.Errorf("execution %d has no runtime snapshot (创建于快照功能上线前)，无法撤回", execID)
	}
	target, err := s.snapshots.Get("execution", execID, revision)
	if err != nil {
		return nil, err
	}

	// 去重快路径：目标与当前内容语义等价且未指定 nodeOverride → 无需重置/写回，
	// 直接返回 deduped（引擎每次 Load 重新生成节点 uuid，走引擎导出的字节级
	// sha256 去重在 restore 路径永不命中，故用语义等价判定）
	if nodeOverride == "" && snapshotEquivalent(runtime.StripRuntimeSections(*exec.RuntimeYAML), target.YAMLContent) {
		s.auditRecord("restore_execution_snapshot", fmt.Sprintf("%d", execID),
			fmt.Sprintf("revision=%d deduped=true", revision))
		return &RestoreExecutionResult{ResetNodes: []string{}, Deduped: true}, nil
	}

	ctx := context.Background()
	// 从 DB 快照重建实例（DB 快照总是最新的，内存态可随意丢弃 = 天然回滚基础）
	if err := s.runtime.LoadExecution(ctx, execID, *exec.RuntimeYAML, s.executionMetadataValues(exec)); err != nil {
		return nil, err
	}

	// 计算受影响节点集：nodeOverride 时跳过自动计算，直接以该节点为唯一 root
	var roots []string
	if nodeOverride != "" {
		roots = []string{nodeOverride}
	} else {
		currentStripped := runtime.StripRuntimeSections(*exec.RuntimeYAML)
		// target 存储时已剥离 runtime 段（口径见 snapshot.Record 的调用方）
		roots, err = resetRootsForRestore(currentStripped, target.YAMLContent)
		if err != nil {
			return nil, err
		}
	}

	// 逐 root 调引擎重置（幂等：已清态节点重复重置无害），并集按首次出现顺序
	resetSet := make(map[string]bool, len(roots))
	var resetNodes []string
	for _, root := range roots {
		reset, err := s.runtime.ResetFromNode(ctx, execID, root)
		if err != nil {
			return nil, err
		}
		for _, id := range reset {
			if !resetSet[id] {
				resetSet[id] = true
				resetNodes = append(resetNodes, id)
			}
		}
	}

	// 写回目标图：重置后节点已可修改，engine UpdateConfig 的
	// "已执行节点不可改/删"限制不再拦截
	if err := s.runtime.UpdateExecutionConfig(ctx, execID, target.YAMLContent); err != nil {
		return nil, err
	}

	// 导出并持久化（一个事务原子生效）
	snapshot, err := s.runtime.ExportExecutionConfig(execID)
	if err != nil {
		return nil, fmt.Errorf("failed to export execution snapshot: %w", err)
	}
	if snapshot == "" {
		return nil, fmt.Errorf("failed to export execution snapshot: empty config")
	}
	if note == "" {
		note = fmt.Sprintf("restored from rev %d", revision)
	}

	tx, err := s.db.Beginx()
	if err != nil {
		return nil, fmt.Errorf("failed to persist restore: %w", err)
	}
	if _, err := tx.Exec("UPDATE executions SET runtime_yaml = ? WHERE id = ?", snapshot, execID); err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("failed to persist restore: %w", err)
	}
	if len(resetNodes) > 0 {
		placeholders := make([]string, len(resetNodes))
		args := make([]interface{}, 0, len(resetNodes)+1)
		args = append(args, execID)
		for i, id := range resetNodes {
			placeholders[i] = "?"
			args = append(args, id)
		}
		query := "UPDATE execution_nodes SET status = 'pending', started_at = NULL, completed_at = NULL, duration_ms = NULL, output = NULL, error = NULL WHERE execution_id = ? AND node_id IN (" +
			strings.Join(placeholders, ",") + ")"
		if _, err := tx.Exec(query, args...); err != nil {
			tx.Rollback()
			return nil, fmt.Errorf("failed to persist restore: %w", err)
		}
	}
	inserted, err := s.snapshots.Record(tx, "execution", execID,
		runtime.StripRuntimeSections(snapshot), "restore", note)
	if err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("failed to persist restore: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("failed to persist restore: %w", err)
	}

	// metadata 中被重置节点的输出键清理（独立执行：内部自管 DB 写，
	// 不纳入上方事务——与 ResetExecutionFromNode 行为一致）
	s.pruneResetNodesMetadata(execID, resetNodes)

	result := &RestoreExecutionResult{ResetNodes: resetNodes, Deduped: !inserted}
	if inserted {
		latest, err := s.snapshots.Latest("execution", execID)
		if err != nil {
			return nil, err
		}
		result.Revision = latest.Revision
	}

	s.eventBus.Publish(event.Event{
		Type: "execution.updated",
		Data: map[string]interface{}{
			"execution_id": execID,
			"workflow_id":  exec.WorkflowID,
		},
	})
	s.auditRecord("restore_execution_snapshot", fmt.Sprintf("%d", execID),
		fmt.Sprintf("revision=%d new_revision=%d reset=%d deduped=%v", revision, result.Revision, len(resetNodes), result.Deduped))
	return result, nil
}

// resetRootsForRestore 计算快照撤回需要重置的节点集合与起点：
// current/target 两份剥离 runtime 段的快照逐节点比较（去掉 runtime 键后
// 规范化 JSON 比较），内容有变化的节点为 affected；起点 = affected 中
// "没有来自其他 affected 节点的入边"者（用 current 侧 Graph 文本解析边集）。
// 仅存在于 target 的节点不算 affected（当前图中无状态可重置，UpdateConfig
// 会以未运行节点新增）。Graph 缺失/解析失败返回错误，不退化为全部重置。
func resetRootsForRestore(currentYAML, targetYAML string) ([]string, error) {
	curNodes, curGraph, err := parseSnapshotGraph(currentYAML)
	if err != nil {
		return nil, fmt.Errorf("failed to parse current snapshot: %w", err)
	}
	tgtNodes, _, err := parseSnapshotGraph(targetYAML)
	if err != nil {
		return nil, fmt.Errorf("failed to parse target snapshot: %w", err)
	}

	var affected []string
	for id, curDef := range curNodes {
		tgtDef, ok := tgtNodes[id]
		if !ok || curDef != tgtDef {
			affected = append(affected, id)
		}
	}
	if len(affected) == 0 {
		return nil, nil
	}
	sort.Strings(affected)

	edges, err := parseGraphEdges(curGraph)
	if err != nil {
		return nil, err
	}
	affectedSet := make(map[string]bool, len(affected))
	for _, id := range affected {
		affectedSet[id] = true
	}
	var roots []string
	for _, n := range affected {
		isRoot := true
		for _, e := range edges {
			// 来自其他 affected 节点的入边 → 非起点（会被该起点连同下游一起重置）
			if e.target == n && e.source != n && affectedSet[e.source] {
				isRoot = false
				break
			}
		}
		if isRoot {
			roots = append(roots, n)
		}
	}
	return roots, nil
}

// parseSnapshotGraph 解析快照 YAML：返回各节点的规范化定义与 Graph 文本。
// 节点定义按引擎 nodeConfigEqual 的忽略口径规范化：runtime/id/name/description
// 与步骤 id 不参与比较（运行时重新分配，非用户配置差异），其余键经 JSON
// 序列化（键序确定）后比较。兼容小写 nodes/graph 键。
// Graph 缺失或为空 → 错误（撤回需要边集计算重置起点，不能退化）。
func parseSnapshotGraph(snapshotYAML string) (nodes map[string]string, graph string, err error) {
	var doc map[string]interface{}
	if err := yaml.Unmarshal([]byte(snapshotYAML), &doc); err != nil {
		return nil, "", fmt.Errorf("yaml parse failed: %w", err)
	}
	nodesRaw, _ := doc["Nodes"].(map[string]interface{})
	if nodesRaw == nil {
		nodesRaw, _ = doc["nodes"].(map[string]interface{})
	}
	nodes = make(map[string]string, len(nodesRaw))
	for id, v := range nodesRaw {
		obj, ok := v.(map[string]interface{})
		if !ok {
			continue
		}
		normalized, err := normalizeNodeDef(obj)
		if err != nil {
			return nil, "", fmt.Errorf("node %s normalize failed: %w", id, err)
		}
		nodes[id] = normalized
	}
	if g, _ := doc["Graph"].(string); strings.TrimSpace(g) != "" {
		graph = g
	} else if g, _ := doc["graph"].(string); strings.TrimSpace(g) != "" {
		graph = g
	} else {
		return nil, "", fmt.Errorf("snapshot has no (or empty) Graph section")
	}
	return nodes, graph, nil
}

// normalizeNodeDef 节点定义规范化（对齐引擎 nodeConfigEqual 的忽略口径）：
// 剥离 runtime/id/name/description 与步骤 id 后 marshal 成键序确定的 JSON。
// 空与 nil 的 config 归一化（引擎 configCanonical 同款：空 map 与缺失等价）。
func normalizeNodeDef(obj map[string]interface{}) (string, error) {
	delete(obj, "runtime")
	delete(obj, "id")
	delete(obj, "name")
	delete(obj, "description")
	if steps, ok := obj["steps"].([]interface{}); ok {
		for _, s := range steps {
			if sm, ok := s.(map[string]interface{}); ok {
				delete(sm, "id")
			}
		}
	}
	if cfg, ok := obj["config"].(map[string]interface{}); ok && len(cfg) == 0 {
		delete(obj, "config")
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// snapshotEquivalent 判断两份剥离 runtime 段的快照是否语义等价（节点集、
// Graph、其余顶层段均一致）。用于 execution restore 的去重快路径：
// 引擎每次 Load 都重新生成节点 uuid，导出字节必变，字节级 sha256 去重
// 在 restore 路径永不命中；语义等价判定才能实现契约的
// "目标内容 == 当前内容 → 不产生新版本"。
func snapshotEquivalent(currentYAML, targetYAML string) bool {
	curNodes, curGraph, err := parseSnapshotGraph(currentYAML)
	if err != nil {
		return false
	}
	tgtNodes, tgtGraph, err := parseSnapshotGraph(targetYAML)
	if err != nil {
		return false
	}
	if curGraph != tgtGraph || len(curNodes) != len(tgtNodes) {
		return false
	}
	for id, def := range curNodes {
		if tgtNodes[id] != def {
			return false
		}
	}
	// 其余顶层段（Param/Executors/Name/Version 等）规范化比较
	curTop, err := topLevelWithout(currentYAML, "Nodes", "Graph", "nodes", "graph")
	if err != nil {
		return false
	}
	tgtTop, err := topLevelWithout(targetYAML, "Nodes", "Graph", "nodes", "graph")
	if err != nil {
		return false
	}
	return curTop == tgtTop
}

// topLevelWithout 解析 YAML 并返回去掉指定顶层键后的规范化 JSON
func topLevelWithout(snapshotYAML string, without ...string) (string, error) {
	var doc map[string]interface{}
	if err := yaml.Unmarshal([]byte(snapshotYAML), &doc); err != nil {
		return "", err
	}
	for _, k := range without {
		delete(doc, k)
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// graphEdge mermaid 迁移边的有向边（source → target）
type graphEdge struct {
	source string
	target string
}

// parseGraphEdges 从 Graph 文本（stateDiagram-v2 / flowchart）解析迁移边集。
// 非迁移行（stateDiagram-v2 头、subgraph/end、注释）跳过；行内 label/装饰剥离。
// 仅当文本非空时调用（空 Graph 已在上游拒绝）。
func parseGraphEdges(graphText string) ([]graphEdge, error) {
	var edges []graphEdge
	for _, line := range strings.Split(graphText, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "%%") {
			continue
		}
		idx := strings.Index(trimmed, "-->")
		if idx < 0 {
			continue
		}
		source := stripMermaidID(strings.TrimSpace(trimmed[:idx]))
		rest := strings.TrimSpace(trimmed[idx+3:])
		// flowchart 管道标签 -->|label| B
		if strings.HasPrefix(rest, "|") {
			if end := strings.Index(rest[1:], "|"); end >= 0 {
				rest = strings.TrimSpace(rest[1+end+1:])
			}
		}
		// stateDiagram 行尾标签 A --> B: label
		if ci := strings.Index(rest, ":"); ci >= 0 {
			rest = strings.TrimSpace(rest[:ci])
		}
		target := stripMermaidID(rest)
		if source == "" || target == "" {
			continue
		}
		edges = append(edges, graphEdge{source: source, target: target})
	}
	return edges, nil
}

// stripMermaidID 剥离节点 ID 的装饰（flowchart 的 A[文本] 形态），
// 保留终态标记 [*]
func stripMermaidID(id string) string {
	id = strings.TrimSpace(id)
	if id == "[*]" {
		return id
	}
	if i := strings.Index(id, "["); i >= 0 {
		id = strings.TrimSpace(id[:i])
	}
	return id
}

// updateExecutionGraph 续跑/快照更新的公共部分：状态检查 → 读快照与历史 metadata →
// LoadExecution 重建实例 → 有 yaml 时展开+校验+UpdateConfig 比对更新图 → 持久化新快照。
// snapshotSource 为快照版本埋点来源（ContinueExecution=continue / UpdateExecutionSnapshot=edit）
func (s *WorkflowService) updateExecutionGraph(execID int64, yamlContent, snapshotSource string) error {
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
		// “改完未跑/运行中途”期间前端渲染与再次续跑都应看到新图。
		// 版本埋点按调用方来源标注（continue/edit）
		if snapshot, err := s.runtime.ExportExecutionConfig(execID); err == nil && snapshot != "" {
			s.persistRuntimeSnapshot(execID, snapshot)
			s.recordExecutionSnapshot(execID, snapshot, snapshotSource, "")
			s.pruneRemovedNodeRecords(execID, snapshot)
		}
	}
	return nil
}

// pruneRemovedNodeRecords 清理执行记录里「快照已删除」的节点记录：快照是图定义单一事实来源，
// 记录里残留 failed/cancelled 会让 continue 把它们当重跑对象但展开时找不到定义 → 整轮失败。
// 在 updateExecutionGraph 持久化新快照后调用，对比快照 Nodes 键与 DB execution_nodes 集合。
func (s *WorkflowService) pruneRemovedNodeRecords(execID int64, snapshotYAML string) {
	var cfg struct {
		Nodes map[string]interface{} `yaml:"Nodes"`
	}
	if err := yaml.Unmarshal([]byte(snapshotYAML), &cfg); err != nil || cfg.Nodes == nil {
		return // 解析失败跳过清理，不影响主流程
	}
	var dbIDs []string
	if err := s.db.Select(&dbIDs, "SELECT node_id FROM execution_nodes WHERE execution_id = ?", execID); err != nil {
		return
	}
	var removed []string
	for _, id := range dbIDs {
		if _, ok := cfg.Nodes[id]; !ok {
			removed = append(removed, id)
		}
	}
	if len(removed) == 0 {
		return
	}
	query := "DELETE FROM execution_nodes WHERE execution_id = ? AND node_id IN (" + strings.Repeat("?,", len(removed)-1) + "?)"
	args := []interface{}{execID}
	for _, id := range removed {
		args = append(args, id)
	}
	if _, err := s.db.Exec(query, args...); err == nil {
		s.auditRecord("prune_removed_node_records", fmt.Sprintf("%d", execID),
			fmt.Sprintf("removed=%v", removed))
	}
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
	// 快照版本埋点（source=run）：执行启动 t=0 冻结初始快照
	s.recordExecutionSnapshot(execID, yamlConfig, "run", "")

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
	res, _ := s.db.Exec(`
		INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, execID, nodeName, nodeName, "", "error", message, "", time.Now())

	data := map[string]interface{}{
		"execution_id": execID,
		"node_id":      nodeName,
		"node_name":    nodeName,
		"step_name":    "",
		"level":        "error",
		"message":      message,
		"output":       "",
		"timestamp":    time.Now(),
	}
	// 与 handleLogEntry 一致：带上落库 id 供前端游标分页/去重
	if res != nil {
		if newID, err := res.LastInsertId(); err == nil && newID > 0 {
			data["id"] = newID
		}
	}

	s.eventBus.Publish(event.Event{
		Type: "execution.log",
		Data: data,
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

// ExecutionLogQuery 执行日志查询条件。
//
// 分页有三套口径（互斥，优先级 BeforeID > AfterID > Offset）：
//   - Offset：传统偏移分页。深翻页时 SQLite 仍要扫过 offset 行，且并发追加会让
//     页边界漂移（重复/漏行）——只保留给 CLI / 旧客户端；
//   - BeforeID：只取 id < BeforeID（desc 序下即「更早一页」），用于前端向上懒加载；
//   - AfterID：只取 id > AfterID（「比这条更新的」），用于 SSE 断线重连后补齐缺口。
//
// 游标基于自增主键 id（与写入顺序严格一致），不受实时追加影响：
// 无论窗口里新增多少条，游标都不变。
type ExecutionLogQuery struct {
	ExecutionID int64
	NodeID      string
	Level       string
	Search      string
	Order       string
	Limit       int
	Offset      int
	BeforeID    int64
	AfterID     int64
}

// GetExecutionLogs 获取执行日志。
// order 支持 asc/desc（默认 asc），desc 用于前端「取最后 N 条 + 向上懒加载更旧日志」。
// 排序按 id（自增主键，与写入顺序严格一致），避免同毫秒 timestamp 导致分页错位。
// nodeID 同时匹配 node_id 与 node_name（节点包可能把展示名写入 node_name）。
// search 对 message 做 LIKE 模糊匹配，让搜索覆盖未加载的旧日志。
//
// 响应额外给出 has_more（是否还有下一页）与回显的 before_id/after_id，
// 让前端不必用「已加载条数 vs total」推算（实时追加会让差值失真）。
func (s *WorkflowService) GetExecutionLogs(q ExecutionLogQuery) (map[string]interface{}, error) {
	if q.Limit < 1 || q.Limit > 1000 {
		q.Limit = 100
	}

	// 过滤条件（total 只按过滤条件统计，不含游标：翻页过程中 total 不漂移）
	var filterConds []string
	var filterArgs []interface{}
	filterConds = append(filterConds, "execution_id = ?")
	filterArgs = append(filterArgs, q.ExecutionID)
	if q.NodeID != "" {
		filterConds = append(filterConds, "(node_id = ? OR node_name = ?)")
		filterArgs = append(filterArgs, q.NodeID, q.NodeID)
	}
	if q.Level != "" {
		filterConds = append(filterConds, "level = ?")
		filterArgs = append(filterArgs, q.Level)
	}
	if q.Search != "" {
		filterConds = append(filterConds, "message LIKE ?")
		filterArgs = append(filterArgs, "%"+q.Search+"%")
	}

	var total int
	whereFilter := "WHERE " + strings.Join(filterConds, " AND ")
	if err := s.db.Get(&total, "SELECT COUNT(*) FROM execution_logs "+whereFilter, filterArgs...); err != nil {
		return nil, fmt.Errorf("failed to count logs: %w", err)
	}

	// 游标条件叠加在过滤条件之上；带游标时 offset 无意义（忽略，避免双重裁剪）
	conds := append([]string{}, filterConds...)
	args := append([]interface{}{}, filterArgs...)
	offset := q.Offset
	if offset < 0 {
		offset = 0
	}
	cursorUsed := false
	if q.BeforeID > 0 {
		conds = append(conds, "id < ?")
		args = append(args, q.BeforeID)
		cursorUsed = true
	}
	if q.AfterID > 0 {
		conds = append(conds, "id > ?")
		args = append(args, q.AfterID)
		cursorUsed = true
	}
	if cursorUsed {
		offset = 0
	}

	sortOrder := "ASC"
	desc := strings.EqualFold(q.Order, "desc")
	if desc {
		sortOrder = "DESC"
	}
	whereClause := "WHERE " + strings.Join(conds, " AND ")
	query := "SELECT * FROM execution_logs " + whereClause + " ORDER BY id " + sortOrder + " LIMIT ? OFFSET ?"
	queryArgs := append(append([]interface{}{}, args...), q.Limit, offset)

	logs := []model.ExecutionLog{}
	if err := s.db.Select(&logs, query, queryArgs...); err != nil {
		return nil, fmt.Errorf("failed to get logs: %w", err)
	}

	// has_more：满页时再探一条，避免前端靠 total 推算（实时追加下不可靠）
	hasMore := false
	if len(logs) >= q.Limit && len(logs) > 0 {
		boundary := logs[len(logs)-1].ID
		op := "<"
		if !desc {
			op = ">"
		}
		probeConds := append(append([]string{}, conds...), "id "+op+" ?")
		probeArgs := append(append([]interface{}{}, args...), boundary)
		var probe int
		if err := s.db.Get(&probe, "SELECT COUNT(*) FROM execution_logs WHERE "+strings.Join(probeConds, " AND "), probeArgs...); err != nil {
			return nil, fmt.Errorf("failed to check log page: %w", err)
		}
		hasMore = probe > 0
	}

	return map[string]interface{}{
		"items":     logs,
		"total":     total,
		"limit":     q.Limit,
		"offset":    offset,
		"before_id": q.BeforeID,
		"after_id":  q.AfterID,
		"has_more":  hasMore,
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

// RecentExecutionLogsSince 返回环形缓冲区中 id 大于 afterID 的日志条目（SSE 重连回放用）。
// afterID <= 0 等价于 RecentExecutionLogs（客户端未带游标）。
func (s *WorkflowService) RecentExecutionLogsSince(executionID int64, afterID int64) []map[string]interface{} {
	return s.logRing.Since(executionID, afterID)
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
	// 带上落库自增 id：前端据此做游标分页/断线补缺口与去重（unix 时间戳同毫秒
	// 无法区分两条日志，id 是唯一稳定键）。取不到 id 时不写该字段，保持兼容
	if res, err := s.db.Exec(`INSERT INTO execution_logs (execution_id, node_id, node_name, step_name, level, message, output, timestamp)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		execID, entry.Node, entry.Node, entry.Step, strings.ToLower(string(entry.Level)), entry.Message, entry.Output, ts); err == nil {
		if newID, idErr := res.LastInsertId(); idErr == nil && newID > 0 {
			logData["id"] = newID
		}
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
