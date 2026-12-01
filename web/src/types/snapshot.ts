import type { PaginatedResponse } from './api'

/**
 * YAML 快照（workflow 模板 / execution 运行时快照通用）。
 * 契约：docs/plans/yaml-snapshot-contract.md §5。
 */
export interface SnapshotItem {
  revision: number
  /** create | edit | restore | run | finish | continue | reset（未知值前端按原文展示） */
  source: string
  sha256: string
  note?: string
  size: number
  createdAt: string
  /** 仅 with_stat=true 时返回：与上一版的行级差异统计 */
  diffStat?: SnapshotDiffStat
}

export interface SnapshotDiffStat {
  added: number
  removed: number
}

/** 单版详情（GET /snapshots/:revision，UI 面板经由 diff 接口取内容，详情保留给未来用） */
export interface SnapshotDetail extends SnapshotItem {
  yaml: string
}

/** GET /snapshots 响应（列表新→旧） */
export type SnapshotPage = PaginatedResponse<SnapshotItem>

/**
 * GET /snapshots/:revision/diff 响应。
 * to 侧为当前活内容时 toRevision 可能与列表最新版一致；from/to 以后端返回为准。
 */
export interface SnapshotDiffResult {
  fromRevision: number
  toRevision: number | null
  fromSha256: string
  toSha256: string
  diffStat: SnapshotDiffStat
  /** unidiff 文本；任一侧过大时为 ""，此时 truncated=true（stat 仍计算） */
  diff: string
  truncated: boolean
}

/** POST /workflows/:id/snapshots/:revision/restore 响应 */
export interface RestoreWorkflowResult {
  id: number
  restored: boolean
  deduped: boolean
  /** 新产生的版本号；deduped=true 时为 0 */
  revision: number
}

/** POST /executions/:id/snapshots/:revision/restore 响应（两步法：写回 + ResetFromNode） */
export interface RestoreExecutionResult {
  executionId: number
  restored: boolean
  deduped: boolean
  revision: number
  /** 被重置回未执行态的节点（BFS 序并集） */
  resetNodes: string[]
}

export type RestoreSnapshotResult = RestoreWorkflowResult | RestoreExecutionResult
