import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { GitBranch, Container, Code, Trash2, Eye, Play, AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import Select from '@/components/Select'
import type { NodeDefinition } from '@/types/node'

interface NodeCardProps {
  /** 同名节点的所有版本，卡片内可切换，默认展示最新版本 */
  versions: NodeDefinition[]
  onView: (node: NodeDefinition) => void
  onTest: (node: NodeDefinition) => void
  onDelete: (nodeId: string) => void
}

/** 版本号降序比较：数字段按数值比较，非数字段按字符串比较，空版本归一为 '0' */
function compareVersionsDesc(a?: string, b?: string): number {
  const pa = (a || '0').split('.')
  const pb = (b || '0').split('.')
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? '0'
    const sb = pb[i] ?? '0'
    const na = Number(sa)
    const nb = Number(sb)
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return nb - na
    } else if (sa !== sb) {
      return sb.localeCompare(sa)
    }
  }
  return 0
}

export default function NodeCard({ versions, onView, onTest, onDelete }: NodeCardProps) {
  const { t } = useTranslation()
  // 版本降序：最新版本排前面，作为默认选中项
  const sortedVersions = useMemo(
    () => [...versions].sort((a, b) => compareVersionsDesc(a.version, b.version)),
    [versions]
  )
  const [selectedId, setSelectedId] = useState(sortedVersions[0]?.id)
  // 选中版本被删除后回退到当前最新版本
  const node = sortedVersions.find((n) => n.id === selectedId) ?? sortedVersions[0]
  const isImageNode = node.nodeType === 'image'
  const hasMultipleVersions = sortedVersions.length > 1
  // 执行器声明与一致性（后端 executorCheck）：列表接口即回传，无需额外请求
  const check = node.executorCheck
  const checkTypes = check?.types ?? []
  const issues = check?.issues ?? []

  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={{ type: 'spring', stiffness: 300, damping: 25 }}
      className="relative group rounded-2xl bg-white/[0.05] border border-white/10 
                 hover:border-white/20 hover:bg-white/[0.08] transition-all duration-300
                 p-5 flex flex-col gap-3"
    >
      {/* 头部：图标 + 名称 */}
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500/20 to-purple-500/20 
                        flex items-center justify-center text-xl flex-shrink-0">
          {node.icon || (isImageNode ? '🐳' : '⚙️')}
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-white/90 font-semibold text-sm truncate">
            {node.displayName || node.name}
          </h3>
          <p className="text-white/40 text-xs mt-0.5 line-clamp-2">
            {node.description || t('node.noDescription')}
          </p>
        </div>
      </div>

      {/* 类型标签 */}
      <div className="flex items-center gap-2 flex-wrap">
        {isImageNode ? (
          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full 
                           bg-blue-500/10 text-blue-400 border border-blue-500/20">
            <Container size={10} />
            {t('node.imageNode')}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full 
                           bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <Code size={10} />
            {node.language || 'code'}
          </span>
        )}
        {/* 版本：多版本可切换，单版本静态展示 */}
        {hasMultipleVersions ? (
          <Select
            value={node.id}
            onChange={setSelectedId}
            options={sortedVersions.map((v) => ({
              value: v.id,
              label: `v${v.version || '1.0.0'}`,
            }))}
            className="w-28"
            triggerClassName="px-2 py-0.5 rounded-full text-[10px] text-white/50"
          />
        ) : (
          <span className="text-[10px] text-white/30">
            v{node.version || '1.0.0'}
          </span>
        )}
      </div>

      {/* 执行器声明：支持类型 + 偏好；声明不一致（如选 docker 却未打包进镜像）直接提示 */}
      {check && (checkTypes.length > 0 || issues.length > 0) && (
        <div className="flex items-center gap-2 flex-wrap">
          {checkTypes.map((execType) => (
            <span
              key={execType}
              className={`inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border ${
                execType === 'docker'
                  ? 'bg-sky-500/10 text-sky-300 border-sky-500/20'
                  : 'bg-white/5 text-white/50 border-white/10'
              }`}
              title={
                execType === 'docker' && check.dockerOk
                  ? t('canvas.executorDeclDockerOk')
                  : undefined
              }
            >
              {execType === 'docker' ? <Container size={10} /> : null}
              {execType === 'docker'
                ? 'docker'
                : execType === 'local'
                  ? t('canvas.executorDeclLocalOnly')
                  : execType}
              {check.preferred === execType ? ` · ${t('canvas.executorDeclPreferred')}` : ''}
            </span>
          ))}
          {issues.length > 0 && (
            <span
              className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full
                         bg-amber-400/10 text-amber-300 border border-amber-400/30"
              title={issues.join('\n')}
            >
              <AlertTriangle size={10} />
              {t('canvas.executorDeclIssues')}
            </span>
          )}
        </div>
      )}

      {/* 镜像地址（仅镜像节点） */}
      {isImageNode && node.image && (
        <div className="flex items-center gap-1.5 text-xs">
          <Container size={12} className="text-blue-400 flex-shrink-0" />
          <span className="text-blue-400/80 font-mono truncate">{node.image}</span>
        </div>
      )}

      {/* Git 地址（仅代码节点且有来源） */}
      {!isImageNode && node.sourceURL && (
        <div className="flex items-center gap-1.5 text-xs">
          <GitBranch size={12} className="text-white/30 flex-shrink-0" />
          <span className="text-white/30 font-mono truncate">{node.sourceURL}</span>
        </div>
      )}

      {/* 标签 */}
      {node.tags && node.tags.length > 0 && (
        <div className="flex gap-1 flex-wrap">
          {node.tags.map((tag) => (
            <span
              key={tag}
              className="text-[10px] px-1.5 py-0.5 rounded bg-white/5 text-white/40 
                       border border-white/5"
            >
              #{tag}
            </span>
          ))}
        </div>
      )}

      {/* 操作按钮 */}
      <div className="flex gap-2 mt-auto pt-2 border-t border-white/5">
        <button
          onClick={() => onView(node)}
          className="flex items-center gap-1 text-[11px] px-3 py-1.5 rounded-lg
                     bg-white/5 text-white/60 hover:bg-white/10 hover:text-white
                     transition-all"
        >
          <Eye size={12} />
          {t('node.view')}
        </button>
        {!isImageNode && (
          <button
            onClick={() => onTest(node)}
            className="flex items-center gap-1 text-[11px] px-3 py-1.5 rounded-lg
                       bg-indigo-500/10 text-indigo-400 hover:bg-indigo-500/20
                       transition-all"
          >
            <Play size={12} />
            {t('node.test')}
          </button>
        )}
        <button
          onClick={() => onDelete(node.id)}
          className="flex items-center gap-1 text-[11px] px-3 py-1.5 rounded-lg
                     bg-rose-500/5 text-rose-400 hover:bg-rose-500/10 
                     transition-all ml-auto"
        >
          <Trash2 size={12} />
          {t('common.delete')}
        </button>
      </div>
    </motion.div>
  )
}
