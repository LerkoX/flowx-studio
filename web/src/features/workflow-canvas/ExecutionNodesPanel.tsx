import { useTranslation } from 'react-i18next'
import { Crosshair } from 'lucide-react'
import { useExecutionStore } from '@/stores/executionStore'
import { requestCanvasFocus } from './canvasFocus'

interface ExecutionNodesPanelProps {
  // 点击节点设置日志过滤后的回调（页面用它切换到日志 tab 给出即时反馈）
  onNodeFiltered?: () => void
}

// 回放态「节点」tab：展示所选执行的节点状态列表，
// 点击节点可按节点过滤日志（后端 node_id 过滤同时匹配 node_id 与 node_name）；
// 失败行额外展示错误摘要并提供「定位」按钮（画布居中 + 高亮该节点，ux B-2）
export default function ExecutionNodesPanel({ onNodeFiltered }: ExecutionNodesPanelProps) {
  const { t } = useTranslation()
  const executionNodes = useExecutionStore((s) => s.executionNodes)
  const loadingNodes = useExecutionStore((s) => s.loadingNodes)
  const nodeFilter = useExecutionStore((s) => s.logFilter.nodeFilter)
  const setLogFilter = useExecutionStore((s) => s.setLogFilter)

  const handleNodeClick = (nodeId: string) => {
    if (nodeFilter === nodeId) {
      // 再次点击已过滤的节点：清除过滤，停留在当前 tab
      setLogFilter({ nodeFilter: null })
      return
    }
    setLogFilter({ nodeFilter: nodeId })
    onNodeFiltered?.()
  }

  // 定位：把画布视野移到该节点并高亮（不改日志过滤——过滤是本行主按钮的语义）
  const handleLocate = (nodeId: string) => {
    requestCanvasFocus(nodeId)
  }

  if (loadingNodes) {
    return <div className="text-center py-8 text-white/30 text-xs">{t('common.loading')}</div>
  }

  if (executionNodes.length === 0) {
    return (
      <div className="text-center py-8 text-white/30 text-xs">
        {t('canvas.noNodeData')}
      </div>
    )
  }

  return (
    <div className="space-y-1.5">
      <div className="text-[11px] text-white/30 px-1 pb-1">
        {t('canvas.nodeFilterHint')}
      </div>
      {executionNodes.map((node) => {
        const filtered = nodeFilter === node.nodeId
        const error = node.status === 'failed' ? node.error?.trim() || undefined : undefined
        return (
          <div
            key={node.id}
            className={`rounded-lg border transition-all ${
              filtered
                ? 'bg-indigo-500/15 border-indigo-500/30'
                : 'bg-white/5 border-transparent hover:bg-white/10'
            }`}
          >
            <div className="flex items-stretch">
              {/* 主体：过滤该节点日志 */}
              <button
                onClick={() => handleNodeClick(node.nodeId)}
                className="flex-1 min-w-0 flex items-center justify-between p-2.5 rounded-lg text-left"
                title={filtered ? t('canvas.clearLogFilter') : t('canvas.filterNodeLogs')}
              >
                <span className="text-xs text-white/80 truncate">{node.nodeName}</span>
                <div className="flex items-center gap-2 shrink-0 ml-2">
                  {node.durationMs ? (
                    <span className="text-[10px] text-white/30">
                      {formatDuration(node.durationMs)}
                    </span>
                  ) : null}
                  <StatusDot status={node.status} />
                </div>
              </button>
              {/* 定位到画布节点（失败行更常用：40+ 节点里靠肉眼找红灯太慢） */}
              <button
                onClick={() => handleLocate(node.nodeId)}
                className="shrink-0 px-2 rounded-r-lg text-white/30 hover:text-white/70
                           hover:bg-white/5 transition-colors"
                title={t('canvas.locateNode')}
                aria-label={`${t('canvas.locateNode')}: ${node.nodeName}`}
                data-testid={`execution-node-locate-${node.nodeId}`}
              >
                <Crosshair size={12} />
              </button>
            </div>
            {/* 失败原因：行内摘要（截断 + title 全文），点击也可直接定位 */}
            {error && (
              <button
                onClick={() => handleLocate(node.nodeId)}
                className="w-full text-left px-2.5 pb-2 -mt-0.5 flex items-start gap-1
                           text-[11px] text-[var(--status-error)] hover:underline decoration-dotted"
                title={error}
                data-testid={`execution-node-error-${node.nodeId}`}
              >
                <span className="truncate min-w-0">{error}</span>
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

function StatusDot({ status }: { status: string }) {
  const colors: Record<string, string> = {
    success: 'bg-emerald-400',
    failed: 'bg-rose-400',
    running: 'bg-cyan-400 animate-pulse',
    pending: 'bg-amber-400',
    skipped: 'bg-slate-400',
  }
  return (
    <span
      className={`w-2 h-2 rounded-full ${colors[status] || colors.pending}`}
    />
  )
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`
}
