package service

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"

	"github.com/LerkoX/flowx-studio/internal/db"
	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx-studio/internal/runtime"
	"github.com/jmoiron/sqlx"
)

// ErrSnapshotNotFound 快照（或 diff 一侧对应的内容）不存在
var ErrSnapshotNotFound = errors.New("snapshot not found")

// 对象类型常量（workflow 模板 / execution 运行时快照共用一张表）
const (
	snapshotObjectWorkflow  = "workflow"
	snapshotObjectExecution = "execution"
)

// maxSnapshotsPerObject 每对象保留的快照版本数上限（超出剪枝最早版本）
const maxSnapshotsPerObject = 100

// SnapshotService YAML 快照服务：workflow 模板与 execution 运行时快照的
// append-only 版本链（记录 / 列表 / 详情 / diff / 撤回 / 剪枝）。
//
// 写入口径：Record 必须在对象内容写入的同一事务里调用（同成功同失败）；
// sha256 与该对象最新版本相同则跳过（内容未变不产生版本）。
type SnapshotService struct {
	db *db.DB
}

// NewSnapshotService 创建快照服务
func NewSnapshotService(database *db.DB) *SnapshotService {
	return &SnapshotService{db: database}
}

// snapshotExec tx 非 nil 时在事务内执行（与调用方的对象写入同事务），
// 否则直连自提交（execution 侧异步埋点用）。
func (s *SnapshotService) snapshotExec(tx *sqlx.Tx, query string, args ...interface{}) (sql.Result, error) {
	if tx != nil {
		return tx.Exec(query, args...)
	}
	return s.db.Exec(query, args...)
}

// snapshotGet tx 非 nil 时在事务内读（能读到同事务未提交的写入，保证
// 去重判断与 revision 计算和调用方的写入严格串行），否则直连读。
func (s *SnapshotService) snapshotGet(tx *sqlx.Tx, dest interface{}, query string, args ...interface{}) error {
	if tx != nil {
		return tx.Get(dest, query, args...)
	}
	return s.db.Get(dest, query, args...)
}

// Record 在对象内容写入的同一事务里追加版本（revision = MAX+1）。
// yamlContent 的 sha256 与该对象最新版本相同时跳过（inserted=false，去重）；
// 插入成功后在同一事务内剪枝到最近 maxSnapshotsPerObject 版。
func (s *SnapshotService) Record(tx *sqlx.Tx, objectType string, objectID int64,
	yamlContent, source, note string) (bool, error) {
	if objectType != snapshotObjectWorkflow && objectType != snapshotObjectExecution {
		return false, fmt.Errorf("invalid snapshot object type %q", objectType)
	}

	sum := sha256.Sum256([]byte(yamlContent))
	sha := hex.EncodeToString(sum[:])

	// 去重：与该对象最新版本内容相同则不产生新版本
	var latestSha string
	err := s.snapshotGet(tx, &latestSha,
		"SELECT yaml_sha256 FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ? ORDER BY id DESC LIMIT 1",
		objectType, objectID)
	if err == nil && latestSha == sha {
		return false, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, fmt.Errorf("failed to read latest snapshot: %w", err)
	}

	var maxRev int64
	if err := s.snapshotGet(tx, &maxRev,
		"SELECT COALESCE(MAX(revision), 0) FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ?",
		objectType, objectID); err != nil {
		return false, fmt.Errorf("failed to read max revision: %w", err)
	}

	if _, err := s.snapshotExec(tx, `
		INSERT INTO workflow_yaml_snapshots
			(object_type, object_id, revision, yaml_content, yaml_sha256, source, note, size_bytes)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, objectType, objectID, maxRev+1, yamlContent, sha, source, note, len(yamlContent)); err != nil {
		return false, fmt.Errorf("failed to insert snapshot: %w", err)
	}

	// 同事务内剪枝：只保留最近 maxSnapshotsPerObject 版（revision 允许空洞）
	if _, err := s.snapshotExec(tx, `
		DELETE FROM workflow_yaml_snapshots
		WHERE object_type = ? AND object_id = ?
		  AND id NOT IN (
			SELECT id FROM workflow_yaml_snapshots
			WHERE object_type = ? AND object_id = ?
			ORDER BY id DESC LIMIT ?
		  )
	`, objectType, objectID, objectType, objectID, maxSnapshotsPerObject); err != nil {
		return false, fmt.Errorf("failed to prune snapshots: %w", err)
	}
	return true, nil
}

// snapshotListColumns 列表/统计查询用列集合（刻意不含大字段 yaml_content）
const snapshotListColumns = `id, object_type, object_id, revision, yaml_sha256, source,
	COALESCE(note, '') AS note, size_bytes, created_at`

// List 快照版本列表（新→旧）。item 不含 yaml_content；
// withStat=true 时附 diffStat（与该版本的前一版做行级 diff；对象内最早一版无前一版，diffStat 为 nil）。
func (s *SnapshotService) List(objectType string, objectID int64, page, pageSize int,
	withStat bool) (*model.PaginatedResponse, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 50
	}

	var total int
	if err := s.db.Get(&total,
		"SELECT COUNT(*) FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ?",
		objectType, objectID); err != nil {
		return nil, fmt.Errorf("failed to count snapshots: %w", err)
	}

	var rows []model.WorkflowYAMLSnapshot
	cols := snapshotListColumns
	if withStat {
		// 统计需要与本版内容做行级 diff，附带大字段；仅本页 N 行，量可控
		cols += ", yaml_content"
	}
	query := "SELECT " + cols + " FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ? ORDER BY id DESC LIMIT ? OFFSET ?"
	if err := s.db.Select(&rows, query, objectType, objectID, pageSize, (page-1)*pageSize); err != nil {
		return nil, fmt.Errorf("failed to list snapshots: %w", err)
	}

	items := make([]SnapshotListItem, 0, len(rows))
	for i := range rows {
		item := SnapshotListItem{WorkflowYAMLSnapshot: rows[i]}
		if withStat {
			// 与前一版（revision 更小的最近一版）diff；对象内最早一版无统计
			var prevContent string
			err := s.db.Get(&prevContent, `
				SELECT yaml_content FROM workflow_yaml_snapshots
				WHERE object_type = ? AND object_id = ? AND revision < ?
				ORDER BY revision DESC LIMIT 1`,
				objectType, objectID, rows[i].Revision)
			switch {
			case err == nil:
				_, added, removed, _ := lineDiff(prevContent, rows[i].YAMLContent, "", "", diffDefaultContext)
				item.DiffStat = &model.DiffStat{Added: added, Removed: removed}
			case errors.Is(err, sql.ErrNoRows):
				// 对象内最早一版：无 diffStat
			default:
				return nil, fmt.Errorf("failed to read previous snapshot: %w", err)
			}
		}
		items = append(items, item)
	}

	return &model.PaginatedResponse{
		Items:    items,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

// Get 单版详情（含 yaml_content）。不存在 → ErrSnapshotNotFound
func (s *SnapshotService) Get(objectType string, objectID int64, revision int64) (*model.WorkflowYAMLSnapshot, error) {
	var snap model.WorkflowYAMLSnapshot
	err := s.db.Get(&snap, `
		SELECT id, object_type, object_id, revision, yaml_content, yaml_sha256, source,
			COALESCE(note, '') AS note, size_bytes, created_at
		FROM workflow_yaml_snapshots
		WHERE object_type = ? AND object_id = ? AND revision = ?`,
		objectType, objectID, revision)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrSnapshotNotFound
		}
		return nil, fmt.Errorf("failed to get snapshot: %w", err)
	}
	return &snap, nil
}

// Latest 对象最新快照。无任何快照 → ErrSnapshotNotFound
func (s *SnapshotService) Latest(objectType string, objectID int64) (*model.WorkflowYAMLSnapshot, error) {
	var rev int64
	if err := s.db.Get(&rev,
		"SELECT COALESCE(MAX(revision), 0) FROM workflow_yaml_snapshots WHERE object_type = ? AND object_id = ?",
		objectType, objectID); err != nil {
		return nil, fmt.Errorf("failed to read max revision: %w", err)
	}
	if rev == 0 {
		return nil, ErrSnapshotNotFound
	}
	return s.Get(objectType, objectID, rev)
}

// Prune 手动收缩：只保留最近 keep 版，返回删除的版本数（运维逃生口；
// Record 内的自动剪枝固定保留 maxSnapshotsPerObject 版，不受此处影响）。
func (s *SnapshotService) Prune(objectType string, objectID int64, keep int) (int64, error) {
	if keep < 1 {
		return 0, fmt.Errorf("keep must be >= 1")
	}
	res, err := s.db.Exec(`
		DELETE FROM workflow_yaml_snapshots
		WHERE object_type = ? AND object_id = ?
		  AND id NOT IN (
			SELECT id FROM workflow_yaml_snapshots
			WHERE object_type = ? AND object_id = ?
			ORDER BY id DESC LIMIT ?
		  )
	`, objectType, objectID, objectType, objectID, keep)
	if err != nil {
		return 0, fmt.Errorf("failed to prune snapshots: %w", err)
	}
	return res.RowsAffected()
}

// DiffResult 快照 diff 结果（unidiff 文本 + 统计）
type DiffResult struct {
	FromRevision int64          `json:"fromRevision"`
	ToRevision   int64          `json:"toRevision"`
	FromSha256   string         `json:"fromSha256"`
	ToSha256     string         `json:"toSha256"`
	DiffStat     model.DiffStat `json:"diffStat"`
	Diff         string         `json:"diff"`
	Truncated    bool           `json:"truncated"`
}

// Diff 两版快照间的行级 diff（unidiff）。
// from/to = 0 的语义：to=0 → 与对象"当前活内容"比较（workflow=workflows.yaml_config；
// execution=StripRuntimeSections(runtime_yaml)）；from=0 → to 的前一版
// （to 也是 0 时取最新版）。任一侧解析不到 → ErrSnapshotNotFound。
// 任一侧行数超限时 diff 字段为空串、truncated=true，diffStat 仍计算（降级）。
func (s *SnapshotService) Diff(objectType string, objectID int64, from, to int64, context int) (*DiffResult, error) {
	// 解析 to 侧
	toText, toRev, toSha, err := s.resolveSide(objectType, objectID, to, true)
	if err != nil {
		return nil, err
	}
	// 解析 from 侧：from=0 → to 的前一版；to 也是 0（当前活内容）时取最新版
	if from == 0 {
		if to == 0 {
			latest, err := s.Latest(objectType, objectID)
			if err != nil {
				return nil, err
			}
			from = latest.Revision
		} else {
			prevRev, err := s.previousRevision(objectType, objectID, to)
			if err != nil {
				return nil, err
			}
			from = prevRev
		}
	}
	fromText, fromRev, fromSha, err := s.resolveSide(objectType, objectID, from, false)
	if err != nil {
		return nil, err
	}

	fromLabel := "rev " + strconv.FormatInt(fromRev, 10)
	toLabel := "rev " + strconv.FormatInt(toRev, 10)
	if to == 0 {
		toLabel = "current"
	}

	diff, added, removed, truncated := lineDiff(fromText, toText, fromLabel, toLabel, context)
	return &DiffResult{
		FromRevision: fromRev,
		ToRevision:   toRev,
		FromSha256:   fromSha,
		ToSha256:     toSha,
		DiffStat:     model.DiffStat{Added: added, Removed: removed},
		Diff:         diff,
		Truncated:    truncated,
	}, nil
}

// resolveSide 解析 diff 单侧内容。
// revision=0 且 allowCurrent → 对象当前活内容（toRev=0，标签 current）；
// 否则取对应快照版本。不存在 → ErrSnapshotNotFound。
func (s *SnapshotService) resolveSide(objectType string, objectID, revision int64, allowCurrent bool) (text string, rev int64, sha string, err error) {
	if revision == 0 {
		if !allowCurrent {
			return "", 0, "", ErrSnapshotNotFound
		}
		text, err := s.liveContent(objectType, objectID)
		if err != nil {
			return "", 0, "", err
		}
		sum := sha256.Sum256([]byte(text))
		return text, 0, hex.EncodeToString(sum[:]), nil
	}
	snap, err := s.Get(objectType, objectID, revision)
	if err != nil {
		return "", 0, "", err
	}
	return snap.YAMLContent, snap.Revision, snap.YAMLSha256, nil
}

// liveContent 对象当前活内容：workflow = workflows.yaml_config 原文；
// execution = 剥离 runtime 段后的 runtime_yaml（与快照存储口径一致）。
// 对象不存在 / execution 无运行时快照 → ErrSnapshotNotFound。
func (s *SnapshotService) liveContent(objectType string, objectID int64) (string, error) {
	switch objectType {
	case snapshotObjectWorkflow:
		var yamlConfig string
		err := s.db.Get(&yamlConfig, "SELECT yaml_config FROM workflows WHERE id = ?", objectID)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", ErrSnapshotNotFound
			}
			return "", fmt.Errorf("failed to read workflow: %w", err)
		}
		return yamlConfig, nil
	case snapshotObjectExecution:
		var runtimeYAML sql.NullString
		err := s.db.Get(&runtimeYAML, "SELECT runtime_yaml FROM executions WHERE id = ?", objectID)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", ErrSnapshotNotFound
			}
			return "", fmt.Errorf("failed to read execution: %w", err)
		}
		if !runtimeYAML.Valid || runtimeYAML.String == "" {
			return "", ErrSnapshotNotFound
		}
		// 剥离 runtime 段：与快照存储口径一致（统一走 runtime.StripRuntimeSections，
		// marshal 按键排序 → 去重 sha256 稳定）
		return runtime.StripRuntimeSections(runtimeYAML.String), nil
	default:
		return "", fmt.Errorf("invalid snapshot object type %q", objectType)
	}
}

// previousRevision 指定版本的前一版（revision 更小的最大值）。无 → ErrSnapshotNotFound
func (s *SnapshotService) previousRevision(objectType string, objectID, revision int64) (int64, error) {
	var prev int64
	err := s.db.Get(&prev, `
		SELECT COALESCE(MAX(revision), 0) FROM workflow_yaml_snapshots
		WHERE object_type = ? AND object_id = ? AND revision < ?`,
		objectType, objectID, revision)
	if err != nil {
		return 0, fmt.Errorf("failed to read previous revision: %w", err)
	}
	if prev == 0 {
		return 0, ErrSnapshotNotFound
	}
	return prev, nil
}

// SnapshotListItem 快照列表项：快照元信息 + 可选 diffStat（vs 前一版，with_stat 时返回）
type SnapshotListItem struct {
	model.WorkflowYAMLSnapshot
	DiffStat *model.DiffStat `json:"diffStat,omitempty"`
}

// SnapshotDetail 快照详情（含 yaml 原文，API 透出用）
type SnapshotDetail struct {
	model.WorkflowYAMLSnapshot
	YAML string `json:"yaml"`
}
