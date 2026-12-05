import { apiClient } from './api'
import type { ApiResponse } from '@/types/api'
import type { Workflow, ExecutorResolutionResult } from '@/types/workflow'
import type { ExecutionStatus, ExecutionNode } from '@/types/execution'

/**
 * 获取工作流列表
 * GET /api/v1/workflows
 */
export async function getWorkflows(params?: {
  status?: string
  search?: string
  node?: string
  exec_status?: string
  page?: number
  page_size?: number
}): Promise<ApiResponse<{ items: Workflow[]; total: number; page: number; pageSize: number }>> {
  const response = await apiClient.get('/api/v1/workflows', { params })
  return response.data
}

/**
 * 获取工作流详情
 * GET /api/v1/workflows/:id
 */
export async function getWorkflow(workflowId: string): Promise<ApiResponse<Workflow>> {
  const response = await apiClient.get(`/api/v1/workflows/${workflowId}`)
  return response.data
}

/**
 * 获取各节点的执行器归属（画布徽章，只读）
 * GET /api/v1/workflows/:id/executors[?executionId=N]
 * 不带 executionId：按当前定义实时解析（与运行链路同一事实源）；
 * 带 executionId：用该执行的运行时快照解析（回放态，不随后续修改漂移）。
 */
export async function getWorkflowExecutors(
  workflowId: string,
  executionId?: string
): Promise<ApiResponse<ExecutorResolutionResult>> {
  const response = await apiClient.get(`/api/v1/workflows/${workflowId}/executors`, {
    params: executionId ? { executionId } : undefined,
  })
  return response.data
}

/**
 * 创建工作流
 * POST /api/v1/workflows
 */
export async function createWorkflow(
  workflow: Omit<Workflow, 'id' | 'createdAt' | 'updatedAt'>
): Promise<ApiResponse<Workflow>> {
  const response = await apiClient.post('/api/v1/workflows', workflow)
  return response.data
}

/**
 * 更新工作流
 * PUT /api/v1/workflows/:id
 * baseRevision：乐观锁基线（GET 时服务端下发的 revision）；带上后若流水线
 * 在本地编辑期间被他端修改，服务端返回 409 而不是静默覆盖。
 */
export async function updateWorkflow(
  workflowId: string,
  workflow: Partial<Workflow> & { baseRevision?: string }
): Promise<ApiResponse<{ id: number }>> {
  const response = await apiClient.put(`/api/v1/workflows/${workflowId}`, workflow)
  return response.data
}

/**
 * 删除工作流
 * DELETE /api/v1/workflows/:id
 */
export async function deleteWorkflow(
  workflowId: string
): Promise<ApiResponse<{ message: string }>> {
  const response = await apiClient.delete(`/api/v1/workflows/${workflowId}`)
  return response.data
}

/**
 * 置顶/取消置顶工作流
 * POST /api/v1/workflows/:id/pin
 * 独立接口而非 updateWorkflow：置顶不是内容变更，不应触发 yamlConfig 乐观锁。
 */
export async function pinWorkflow(
  workflowId: string,
  pinned: boolean
): Promise<ApiResponse<{ id: number; pinned: boolean; pinnedAt?: string }>> {
  const response = await apiClient.post(`/api/v1/workflows/${workflowId}/pin`, { pinned })
  return response.data
}

/**
 * 执行工作流
 * POST /api/v1/workflows/:id/run
 */
export async function runWorkflow(
  workflowId: string,
  params?: Record<string, unknown>,
  dryRun = false
): Promise<
  ApiResponse<{
    executionId: number
    status: string
    streamUrl: string
  }>
> {
  const response = await apiClient.post(`/api/v1/workflows/${workflowId}/run`, {
    parameters: params,
    dry_run: dryRun,
  })
  return response.data
}

/**
 * 续跑已结束的执行实例
 * POST /api/v1/executions/:id/continue
 * 提供 yaml 时先更新执行实例的图（追加/修改未运行节点），随后增量续跑
 */
export async function continueExecution(
  executionId: string,
  yaml?: string,
  run = true
): Promise<ApiResponse<{ executionId: number; status: string }>> {
  const body: Record<string, unknown> = {}
  if (yaml) body.yaml = yaml
  // run=false 仅更新执行快照不运行（后端要求此时必须提供 yaml）——
  // 回放态直接改实例参数时走这条路，不新建执行、不动流水线定义
  if (!run) body.run = false
  const response = await apiClient.post(`/api/v1/executions/${executionId}/continue`, body)
  return response.data
}

/**
 * 暂停运行中的执行实例（层边界暂停：当前层节点执行完后挂起）
 * POST /api/v1/executions/:id/pause
 */
export async function pauseExecution(
  executionId: string
): Promise<ApiResponse<{ executionId: number; status: string }>> {
  const response = await apiClient.post(`/api/v1/executions/${executionId}/pause`)
  return response.data
}

/**
 * 取消执行实例（真终止：运行中节点进程被杀，running/paused 均可）
 * POST /api/v1/executions/:id/cancel
 */
export async function cancelExecution(
  executionId: string
): Promise<ApiResponse<{ executionId: number; status: string }>> {
  const response = await apiClient.post(`/api/v1/executions/${executionId}/cancel`)
  return response.data
}

/**
 * 恢复已暂停的执行实例
 * POST /api/v1/executions/:id/resume
 */
export async function resumeExecution(
  executionId: string
): Promise<ApiResponse<{ executionId: number; status: string }>> {
  const response = await apiClient.post(`/api/v1/executions/${executionId}/resume`)
  return response.data
}

/**
 * 获取执行历史
 * GET /api/v1/executions
 */
export async function getExecutions(params?: {
  workflow_id?: number
  status?: string
  page?: number
  page_size?: number
}): Promise<ApiResponse<{ items: ExecutionStatus[]; total: number; page: number; pageSize: number }>> {
  const response = await apiClient.get('/api/v1/executions', { params })
  return response.data
}

/**
 * 获取执行详情
 * GET /api/v1/executions/:id
 */
export async function getExecution(executionId: string): Promise<ApiResponse<ExecutionStatus>> {
  const response = await apiClient.get(`/api/v1/executions/${executionId}`)
  return response.data
}

/**
 * 获取执行实例的运行时快照 YAML（已剥离 runtime 状态段）。
 * 快照是该执行的独立图定义（与流水线模板解耦），回放态画布按它渲染。
 * hasSnapshot=false 表示快照功能上线前的旧执行，前端回退模板渲染。
 * GET /api/v1/executions/:id/yaml
 */
export async function getExecutionYaml(
  executionId: string
): Promise<ApiResponse<{ yaml: string; hasSnapshot: boolean }>> {
  const response = await apiClient.get(`/api/v1/executions/${executionId}/yaml`)
  return response.data
}

/**
 * 获取执行日志
 * GET /api/v1/executions/:id/logs
 */
export async function getExecutionNodes(
  executionId: string
): Promise<ApiResponse<ExecutionNode[]>> {
  const response = await apiClient.get(`/api/v1/executions/${executionId}/nodes`)
  return response.data
}

/** 节点媒体产物条目（路线 A 媒体通道统一化：path 供 /api/v1/media/file?path= 直读） */
export interface ExecutionMediaItem {
  nodeId: string
  kind: string
  name: string
  path: string
  size: number
  updatedAt: string
}

/**
 * 获取某执行已物化的节点媒体产物清单（刷新/回放恢复预览用）。
 * GET /api/v1/executions/:id/media
 */
export async function getExecutionMedia(
  executionId: string
): Promise<ApiResponse<{ media: ExecutionMediaItem[] }>> {
  const response = await apiClient.get(`/api/v1/executions/${executionId}/media`)
  return response.data
}

export async function getExecutionLogs(
  executionId: string,
  params?: {
    node_id?: string
    level?: string
    search?: string
    order?: 'asc' | 'desc'
    limit?: number
    // 传统偏移分页（向后兼容）。带游标时服务端忽略 offset
    offset?: number
    // 游标分页（按自增 id）：
    //   before_id 取 id 更小的日志（「更早一页」），after_id 取 id 更大的日志（补缺口）
    before_id?: number
    after_id?: number
  }
): Promise<
  ApiResponse<{
    items: Array<{
      id: number
      execution_id: number
      node_id: string
      node_name: string
      level: string
      message: string
      output: string
      timestamp: string
    }>
    total: number
    limit: number
    offset: number
    // 游标回显（未传时为 0）
    before_id?: number
    after_id?: number
    // 还有下一页（满页时服务端额外探一条；旧服务端无此字段）
    has_more?: boolean
  }>
> {
  const response = await apiClient.get(`/api/v1/executions/${executionId}/logs`, { params })
  return response.data
}
