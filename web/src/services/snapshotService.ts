import { apiClient } from './api'
import type { ApiResponse } from '@/types/api'
import type {
  SnapshotPage,
  SnapshotDetail,
  SnapshotDiffResult,
  RestoreSnapshotResult,
} from '@/types/snapshot'

/** 快照归属对象：workflow=流水线模板 / execution=执行运行时快照 */
export type SnapshotKind = 'workflow' | 'execution'

/**
 * 快照历史 API 封装（契约 docs/plans/yaml-snapshot-contract.md §5）。
 * 同一组端点按 kind 分派到 /workflows/:id/... 或 /executions/:id/...，
 * 面板组件不感知路径差异；404 / 409 等经 apiClient 拦截器抛 ApiError{status}。
 */
function base(kind: SnapshotKind, targetId: string): string {
  return kind === 'workflow'
    ? `/api/v1/workflows/${targetId}/snapshots`
    : `/api/v1/executions/${targetId}/snapshots`
}

export interface SnapshotListParams {
  page?: number
  pageSize?: number
  /** true 时每项附 diffStat（与上一版的行级差异） */
  withStat?: boolean
}

/**
 * 版本列表（新→旧）。
 * GET /api/v1/{workflows|executions}/:id/snapshots
 */
export async function fetchSnapshots(
  kind: SnapshotKind,
  targetId: string,
  params?: SnapshotListParams
): Promise<ApiResponse<SnapshotPage>> {
  const response = await apiClient.get(base(kind, targetId), {
    params: params?.pageSize ? { ...params, page_size: params.pageSize } : params,
  })
  return response.data
}

/**
 * 单版详情（含 yaml 原文）。
 * GET /api/v1/{workflows|executions}/:id/snapshots/:revision
 */
export async function fetchSnapshot(
  kind: SnapshotKind,
  targetId: string,
  revision: number
): Promise<ApiResponse<SnapshotDetail>> {
  const response = await apiClient.get(`${base(kind, targetId)}/${revision}`)
  return response.data
}

/**
 * 版本间 diff（unidiff 文本 + 行级统计）。
 * against 缺省 = 与对象「当前活内容」比较（workflow=当前 yamlConfig；
 * execution=剥离 runtime 段后的 runtime_yaml）；against=0 非法。
 * GET /api/v1/{workflows|executions}/:id/snapshots/:revision/diff
 */
export async function fetchSnapshotDiff(
  kind: SnapshotKind,
  targetId: string,
  revision: number,
  against?: number
): Promise<ApiResponse<SnapshotDiffResult>> {
  const response = await apiClient.get(`${base(kind, targetId)}/${revision}/diff`, {
    params: against !== undefined ? { against } : undefined,
  })
  return response.data
}

/**
 * 恢复到指定版本（append-only：产生 source=restore 的新版本）。
 * - workflow：只恢复 yamlConfig，乐观锁冲突 → 409。
 * - execution：两步法（快照写回 + 受影响节点 ResetFromNode）；
 *   running/pending/paused 拒绝 → 409；opts.node 覆盖自动计算的 reset 起点。
 * POST /api/v1/{workflows|executions}/:id/snapshots/:revision/restore
 */
export async function restoreSnapshot(
  kind: SnapshotKind,
  targetId: string,
  revision: number,
  opts?: { note?: string; node?: string }
): Promise<ApiResponse<RestoreSnapshotResult>> {
  const body =
    opts?.note || opts?.node
      ? { ...(opts.note ? { note: opts.note } : {}), ...(opts.node ? { node: opts.node } : {}) }
      : {}
  const response = await apiClient.post(`${base(kind, targetId)}/${revision}/restore`, body)
  return response.data
}
