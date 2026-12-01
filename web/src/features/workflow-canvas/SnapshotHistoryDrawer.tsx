import { AnimatePresence, motion } from 'framer-motion'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import SnapshotHistoryPanel, { type SnapshotHistoryPanelProps } from './SnapshotHistoryPanel'

export interface SnapshotHistoryDrawerProps extends SnapshotHistoryPanelProps {
  open: boolean
  onClose: () => void
}

/**
 * 快照历史右侧抽屉（画布顶栏「历史」入口）。
 * 编辑态展示 workflow 模板版本，回放态（props.kind='execution'）展示该执行的快照版本。
 *
 * 注意（AGENTS.md 红线）：本子树经 AnimatePresence 卸载，内部禁用 framer-motion
 * `layoutId`（一律普通淡入/滑入动画）。遮罩不参与退出动画编排（关闭时立即从 DOM
 * 移除）——参照移动端参数抽屉的事故结论：参与编排时偶发退出不完成，透明遮罩残留
 * 拦截整个画布的点击。
 */
export default function SnapshotHistoryDrawer({
  open,
  onClose,
  ...panelProps
}: SnapshotHistoryDrawerProps) {
  const { t } = useTranslation()

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-sm"
          onClick={onClose}
          data-testid="snapshot-drawer-mask"
        />
      )}
      <AnimatePresence>
        {open && (
          <motion.aside
            key="snapshot-history-drawer"
            data-testid="snapshot-drawer"
            className="fixed right-0 top-0 z-[80] h-full w-full sm:w-[480px]
                       bg-panel/95 backdrop-blur-2xl border-l border-white/10
                       flex flex-col shadow-2xl shadow-black/40"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
          >
            <div className="flex items-center justify-between flex-shrink-0 px-4 py-3 border-b border-white/10">
              <h2 className="text-sm font-semibold text-white/85">{t('snapshot.title')}</h2>
              <button
                onClick={onClose}
                className="p-1.5 rounded-md text-white/40 hover:text-white/80 hover:bg-white/5 transition-colors"
                title={t('common.close')}
              >
                <X size={16} />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden p-4">
              <SnapshotHistoryPanel {...panelProps} />
            </div>
          </motion.aside>
        )}
      </AnimatePresence>
    </>
  )
}
