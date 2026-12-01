/**
 * 时间/时长格式化的**唯一**实现（画布 DOM 与列表页共用，别在组件里再写一份）。
 *
 * 现状：`features/workflow-canvas/**` 里还散着 3 份 `formatDuration`（ExecutionContextBar
 * / ExecutionNodesPanel / WorkflowConfigPanel）与 2 份 `formatDate`（ExecutionContextBar
 * / WorkflowConfigPanel）——该目录正被并行分支修改，合并后再改成从这里 import。
 */
export function formatDate(date: Date): string {
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}
