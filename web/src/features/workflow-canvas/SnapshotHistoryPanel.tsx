import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Loader2, RefreshCw, Undo2 } from 'lucide-react'
import {
  fetchSnapshots,
  fetchSnapshotDiff,
  restoreSnapshot,
  type SnapshotKind,
} from '@/services/snapshotService'
import type { SnapshotDiffResult, SnapshotItem } from '@/types/snapshot'
import { ApiError } from '@/services/api'
import { toast } from '@/stores/toastStore'
import { useConfirm } from '@/hooks/useConfirm'
import { formatDate } from '@/utils/formatters'
import YamlDiffViewer from './YamlDiffViewer'

/** running/pending/paused 的执行拒绝恢复（后端 409），前端先行禁用 */
const RESTORE_BLOCKING_STATUSES = new Set(['running', 'pending', 'paused'])

/** source 徽标配色（字面量类名，Tailwind 不能动态拼接） */
const SOURCE_BADGE_CLASS: Record<string, string> = {
  create: 'bg-cyan-400/10 text-cyan-300 border-cyan-400/20',
  run: 'bg-cyan-400/10 text-cyan-300 border-cyan-400/20',
  edit: 'bg-indigo-400/10 text-indigo-300 border-indigo-400/20',
  continue: 'bg-indigo-400/10 text-indigo-300 border-indigo-400/20',
  restore: 'bg-amber-400/10 text-amber-300 border-amber-400/20',
  reset: 'bg-amber-400/10 text-amber-300 border-amber-400/20',
  finish: 'bg-emerald-400/10 text-emerald-300 border-emerald-400/20',
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : formatDate(d)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

export interface SnapshotHistoryPanelProps {
  /** workflow=流水线模板版本；execution=该执行的运行时快照版本 */
  kind: SnapshotKind
  /** workflow id 或 execution id；null（未加载）时不发请求，显示空态 */
  targetId: string | null
  /** kind=execution 时该执行的状态：running/pending/paused 禁止恢复（后端 409 前置拦截） */
  executionStatus?: string | null
  /** 恢复成功后回调（页面据此刷新画布与工作流数据） */
  onRestored?: () => void
}

/**
 * 快照历史面板：时间线列表 + unidiff 预览 + 恢复/撤回。
 * 数据流（契约 §8.3）：打开 → GET list(with_stat) → 点条目 → GET diff(vs 当前活内容)
 * → 恢复 → confirm(danger) → POST restore → toast → 刷 list + onRestored。
 */
export default function SnapshotHistoryPanel({
  kind,
  targetId,
  executionStatus,
  onRestored,
}: SnapshotHistoryPanelProps) {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()

  const [items, setItems] = useState<SnapshotItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [selectedRev, setSelectedRev] = useState<number | null>(null)
  const [diff, setDiff] = useState<SnapshotDiffResult | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)

  /** 正在提交恢复的版本号（null=空闲）；防重复提交 + 按钮 loading 态 */
  const [restoringRev, setRestoringRev] = useState<number | null>(null)

  // 列表新→旧，items[0] 即最新版本 = 当前版本；items[1] 是「撤回上一步」的目标
  const currentRev = items.length > 0 ? items[0].revision : null
  const undoRev = items.length > 1 ? items[1].revision : null
  const restoreBlocked =
    kind === 'execution' && !!executionStatus && RESTORE_BLOCKING_STATUSES.has(executionStatus)
  const restoreBusy = restoringRev != null

  const loadList = useCallback(async () => {
    if (!targetId) {
      setItems([])
      setTotal(0)
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const resp = await fetchSnapshots(kind, targetId, { page: 1, pageSize: 50, withStat: true })
      setItems(resp.data.items)
      setTotal(resp.data.total)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [kind, targetId])

  // 目标对象切换（含抽屉每次打开）：重置选中态并重新拉列表
  useEffect(() => {
    setSelectedRev(null)
    setDiff(null)
    setDiffError(null)
    void loadList()
  }, [loadList])

  const selectRevision = useCallback(
    async (rev: number) => {
      if (!targetId) return
      setSelectedRev(rev)
      setDiffLoading(true)
      setDiffError(null)
      try {
        // against 缺省 = 与当前活内容比较（契约 §5.1）
        const resp = await fetchSnapshotDiff(kind, targetId, rev)
        setDiff(resp.data)
      } catch (err) {
        setDiff(null)
        setDiffError(err instanceof Error ? err.message : String(err))
      } finally {
        setDiffLoading(false)
      }
    },
    [kind, targetId],
  )

  const doRestore = useCallback(
    async (rev: number) => {
      if (!targetId || restoringRev != null) return
      setRestoringRev(rev)
      try {
        const resp = await restoreSnapshot(kind, targetId, rev)
        // deduped：目标内容与当前一致，服务端未追加新版本（不是错误，如实提示）
        if (resp.data?.deduped) {
          toast.info(t('snapshot.restoreDeduped'))
        } else {
          toast.success(t('snapshot.restoreSuccess'))
        }
        onRestored?.()
        await loadList()
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          toast.error(t('snapshot.restoreRunningRejected'))
        } else {
          const msg = err instanceof Error ? err.message : String(err)
          toast.error(`${t('snapshot.restoreFailed')}: ${msg}`)
        }
      } finally {
        setRestoringRev(null)
      }
    },
    [targetId, kind, restoringRev, onRestored, loadList, t],
  )

  const handleRestore = useCallback(
    async (rev: number) => {
      if (!rev || restoreBlocked) return
      const ok = await confirm({
        title: t('snapshot.restoreConfirmTitle', { revision: rev }),
        message:
          kind === 'execution'
            ? t('snapshot.restoreConfirmExecution')
            : t('snapshot.restoreConfirmMessage'),
        confirmText: t('snapshot.restore'),
        danger: true,
      })
      if (!ok) return
      await doRestore(rev)
    },
    [restoreBlocked, confirm, t, kind, doRestore],
  )

  const restoreDisabledTitle = restoreBlocked ? t('snapshot.restoreNotAllowedHint') : undefined

  const renderBody = () => {
    if (loading) {
      return (
        <div className="flex-1 flex items-center justify-center py-10 text-white/40">
          <Loader2 size={18} className="animate-spin" />
        </div>
      )
    }
    if (loadError) {
      return (
        <div
          data-testid="snapshot-load-error"
          className="flex-1 flex flex-col items-center justify-center gap-3 py-10 text-center"
        >
          <AlertTriangle size={20} className="text-rose-400/80" />
          <p className="text-xs text-white/50">
            {t('snapshot.listFailed')}
            {loadError ? `: ${loadError}` : ''}
          </p>
          <button
            onClick={() => void loadList()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs
                       bg-white/5 text-white/70 hover:bg-white/10 hover:text-white/90 transition-colors"
          >
            <RefreshCw size={12} />
            {t('snapshot.retry')}
          </button>
        </div>
      )
    }
    if (items.length === 0) {
      return (
        <div data-testid="snapshot-empty" className="flex-1 flex flex-col items-center justify-center gap-2 py-10 text-center">
          <p className="text-sm text-white/40">{t('snapshot.empty')}</p>
          <p className="text-xs text-white/25 px-4">{t('snapshot.emptyHint')}</p>
        </div>
      )
    }
    return (
      <div className="flex flex-col gap-1.5" data-testid="snapshot-list">
        {items.map((item) => {
          const isCurrent = item.revision === currentRev
          const badgeClass = SOURCE_BADGE_CLASS[item.source] ?? 'bg-white/5 text-white/50 border-white/10'
          return (
            <button
              key={item.revision}
              data-testid={`snapshot-item-${item.revision}`}
              onClick={() => void selectRevision(item.revision)}
              className={`w-full text-left px-3 py-2 rounded-lg border transition-colors ${
                selectedRev === item.revision
                  ? 'border-indigo-400/40 bg-indigo-400/10'
                  : 'border-white/5 bg-white/[0.03] hover:bg-white/[0.06]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-xs text-white/80 flex-shrink-0">
                  #{item.revision}
                </span>
                <span
                  className={`flex-shrink-0 text-[10px] px-1.5 py-0.5 rounded border ${badgeClass}`}
                >
                  {t(`snapshot.source.${item.source}`, { defaultValue: item.source })}
                </span>
                {isCurrent && (
                  <span
                    data-testid="snapshot-current-badge"
                    className="flex-shrink-0 text-[10px] px-1.5 py-0.5 rounded border
                               bg-emerald-400/10 text-emerald-300 border-emerald-400/20"
                  >
                    {t('snapshot.currentVersion')}
                  </span>
                )}
                <span className="ml-auto text-[11px] text-white/35 flex-shrink-0">
                  {formatTime(item.createdAt)}
                </span>
              </div>
              <div className="flex items-center gap-2 mt-1 text-[11px] min-w-0">
                {item.diffStat && (
                  <span className="flex-shrink-0">
                    <span className="text-emerald-400/90">+{item.diffStat.added}</span>
                    <span className="text-white/25"> / </span>
                    <span className="text-rose-400/90">-{item.diffStat.removed}</span>
                  </span>
                )}
                <span className="text-white/30 flex-shrink-0">{formatSize(item.size)}</span>
                {item.note && (
                  <span className="text-white/35 truncate" title={item.note}>
                    {item.note}
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>
    )
  }

  const renderDiff = () => {
    if (selectedRev == null) return null
    return (
      <div
        data-testid="snapshot-diff"
        className="mt-3 border-t border-white/10 pt-3 min-h-0 flex-1 flex flex-col overflow-hidden"
      >
        <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
          <span className="text-xs font-medium text-white/70">{t('snapshot.diffTitle')}</span>
          {diff && (
            <span className="font-mono text-[11px] text-white/50">
              #{diff.fromRevision}
              {' → '}
              {/* to 侧为当前活内容时后端可能给 0（revision 从 1 起，0 不是合法值）或不给，都按「当前」展示 */}
              {!diff.toRevision ? t('snapshot.currentVersion') : `#${diff.toRevision}`}
            </span>
          )}
          {diff && (
            <span className="text-[11px]" data-testid="snapshot-diff-stat">
              <span className="text-emerald-400/90">
                {t('snapshot.statAdded', { count: diff.diffStat.added })}
              </span>
              <span className="text-white/25"> / </span>
              <span className="text-rose-400/90">
                {t('snapshot.statRemoved', { count: diff.diffStat.removed })}
              </span>
            </span>
          )}
          <button
            data-testid="snapshot-restore-btn"
            onClick={() => void handleRestore(selectedRev)}
            disabled={restoreBlocked || restoreBusy}
            title={restoreDisabledTitle}
            className="ml-auto flex items-center gap-1 px-2.5 py-1 rounded-md text-xs flex-shrink-0
                       bg-amber-500/15 text-amber-300 border border-amber-400/25
                       hover:bg-amber-500/25 transition-colors
                       disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {restoreBusy ? <Loader2 size={11} className="animate-spin" /> : <Undo2 size={11} />}
            {t('snapshot.restore')}
          </button>
        </div>

        <div className="mt-2 min-h-0 flex-1 overflow-auto">
          {diffLoading ? (
            <div className="flex items-center justify-center py-8 text-white/40">
              <Loader2 size={16} className="animate-spin" />
            </div>
          ) : diffError ? (
            <p className="text-xs text-rose-400/80 py-4 text-center">{t('snapshot.diffLoadFailed')}</p>
          ) : diff?.truncated ? (
            <p className="text-xs text-white/45 py-4 text-center" data-testid="snapshot-diff-truncated">
              {t('snapshot.diffTruncated')}
            </p>
          ) : diff?.diff ? (
            <YamlDiffViewer code={diff.diff} />
          ) : (
            <p className="text-xs text-white/40 py-4 text-center" data-testid="snapshot-diff-empty">
              {t('snapshot.diffEmpty')}
            </p>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      {dialog}
      {/* 工具行：版本总数 + 「撤回上一步」快捷入口（= 恢复到 current-1） */}
      <div className="flex items-center justify-between flex-shrink-0 pb-2">
        <span className="text-[11px] text-white/35">
          {t('snapshot.totalCount', { count: total })}
        </span>
        <button
          data-testid="snapshot-undo-btn"
          onClick={() => undoRev && void handleRestore(undoRev)}
          disabled={!undoRev || restoreBlocked || restoreBusy || loading}
          title={
            restoreBlocked
              ? restoreDisabledTitle
              : undoRev
                ? t('snapshot.undoLastHint', { revision: undoRev })
                : t('snapshot.undoLastUnavailable')
          }
          className="flex items-center gap-1 px-2 py-1 rounded-md text-xs
                     bg-white/5 text-white/60 hover:bg-white/10 hover:text-white/85 transition-colors
                     disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {restoreBusy && restoringRev === undoRev ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <Undo2 size={11} />
          )}
          {t('snapshot.undoLast')}
        </button>
      </div>

      {renderBody()}
      {renderDiff()}
    </div>
  )
}
