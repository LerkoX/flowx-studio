import { useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  ImageOff,
  Loader2,
  PauseCircle,
  SkipForward,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * 节点空态（「还没有内容可展示」）的**唯一**状态→文案映射 + 渲染组件。
 *
 * 背景：节点卡片的 widget 区/数据区在「没有输出」时曾各自写死一句「等待执行…」，
 * 执行失败、被跳过、已取消的节点也照样显示这句话——与卡片顶部真实的失败摘要
 * 直接矛盾，误导用户以为任务还没开始（E2E round4 事故）。
 *
 * 口径：
 * - **文案一律由节点状态推导**，不允许各展示点自写字符串；
 * - 文案全部走 i18n（`canvas.emptyState.*`，中英双语），不得硬编码中文；
 * - 只有「确实没有内容可展示」时才出空态（有输出 → 返回 null，调用方不渲染）。
 */

/** 空态种类（与节点/执行状态一一对应，另加媒体/组件侧的两类宿主态） */
export type NodeEmptyStateVariant =
  | 'idle'
  | 'pending'
  | 'running'
  | 'paused'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'successEmpty'
  | 'mediaError'

/** 视觉基调（颜色全部走主题变量，深/浅两套主题都可读） */
export type NodeEmptyStateTone = 'muted' | 'progress' | 'warn' | 'error' | 'ok'

export type NodeEmptyStateIcon =
  | 'clock'
  | 'loader'
  | 'pause'
  | 'alert'
  | 'ban'
  | 'skip'
  | 'check'
  | 'image'

export interface NodeEmptyStateSpec {
  variant: NodeEmptyStateVariant
  tone: NodeEmptyStateTone
  icon: NodeEmptyStateIcon
  /** 主文案 i18n key */
  textKey: string
  /** 是否仍处于「会继续推进」的活跃态（pending/running/paused） */
  live: boolean
  /** 是否展示「查看错误」动作（需要调用方同时给出 errorMessage） */
  errorAction?: boolean
}

type SpecEntry = Omit<NodeEmptyStateSpec, 'variant'>

/** 状态 → 空态映射表（单一事实来源，测试直接断言本表） */
export const NODE_EMPTY_STATE_MAP: Record<NodeEmptyStateVariant, SpecEntry> = {
  idle: {
    tone: 'muted',
    icon: 'clock',
    textKey: 'canvas.emptyState.idle',
    live: true,
  },
  pending: {
    tone: 'progress',
    icon: 'clock',
    textKey: 'canvas.emptyState.pending',
    live: true,
  },
  running: {
    tone: 'progress',
    icon: 'loader',
    textKey: 'canvas.emptyState.running',
    live: true,
  },
  paused: {
    tone: 'warn',
    icon: 'pause',
    textKey: 'canvas.emptyState.paused',
    live: true,
  },
  failed: {
    tone: 'error',
    icon: 'alert',
    textKey: 'canvas.emptyState.failed',
    live: false,
    errorAction: true,
  },
  cancelled: {
    tone: 'warn',
    icon: 'ban',
    textKey: 'canvas.emptyState.cancelled',
    live: false,
  },
  skipped: {
    tone: 'warn',
    icon: 'skip',
    textKey: 'canvas.emptyState.skipped',
    live: false,
  },
  successEmpty: {
    tone: 'ok',
    icon: 'check',
    textKey: 'canvas.emptyState.successEmpty',
    live: false,
  },
  /** 宿主侧探测：widget 未渲染任何内容 / 媒体加载失败（不是节点状态，是展示层故障） */
  mediaError: {
    tone: 'error',
    icon: 'image',
    textKey: 'canvas.emptyState.mediaLoadFailed',
    live: false,
  },
}

/**
 * 节点状态字符串 → 空态种类。
 * 后端可能出现画布态之外的取值（回放态直接播种执行节点记录：pending/cancelled/
 * paused/queued/error/completed…），这里集中收敛，未知取值按 idle 处理。
 */
const STATUS_TO_VARIANT: Record<string, NodeEmptyStateVariant> = {
  idle: 'idle',
  draft: 'idle',
  not_started: 'idle',
  pending: 'pending',
  queued: 'pending',
  waiting: 'pending',
  running: 'running',
  in_progress: 'running',
  paused: 'paused',
  failed: 'failed',
  error: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  skipped: 'skipped',
  success: 'successEmpty',
  succeeded: 'successEmpty',
  completed: 'successEmpty',
}

export function emptyStateVariantForStatus(status?: string | null): NodeEmptyStateVariant {
  if (!status) return 'idle'
  return STATUS_TO_VARIANT[String(status).toLowerCase()] ?? 'idle'
}

export interface ResolveNodeEmptyStateArgs {
  /** 节点状态（原样传入，允许后端新增取值） */
  status?: string | null
  /** 画布正在执行而本节点尚未轮到时置 true（此时 status 通常仍是 idle） */
  pending?: boolean
  /** 本节点是否已有输出——有输出时不会有空态 */
  hasOutput?: boolean
  /** 展示层探测到的媒体/组件加载失败（优先于节点状态） */
  mediaError?: boolean
}

/**
 * 解析出**唯一**的空态描述；返回 null 表示「有内容可展示，调用方不应渲染空态」。
 * 语义优先级：媒体/组件故障 > 有输出（不出空态）> 排队中 > 节点状态。
 */
export function resolveNodeEmptyState({
  status,
  pending,
  hasOutput,
  mediaError,
}: ResolveNodeEmptyStateArgs): NodeEmptyStateSpec | null {
  if (mediaError) return { variant: 'mediaError', ...NODE_EMPTY_STATE_MAP.mediaError }
  if (hasOutput) return null
  if (pending) return { variant: 'pending', ...NODE_EMPTY_STATE_MAP.pending }
  const variant = emptyStateVariantForStatus(status)
  return { variant, ...NODE_EMPTY_STATE_MAP[variant] }
}

/** 空态容器配色（边框/底色 + 文本/图标色，全部走主题变量） */
const TONE_STYLES: Record<NodeEmptyStateTone, { box: string; text: string }> = {
  muted: { box: 'border-white/10 bg-white/[0.02]', text: 'text-[var(--status-idle)]' },
  progress: { box: 'border-cyan-400/20 bg-cyan-400/[0.06]', text: 'text-[var(--status-running)]' },
  warn: {
    box: 'border-amber-400/30 bg-amber-400/[0.08]',
    text: 'text-[var(--warn-text)]',
  },
  error: { box: 'border-rose-400/40 bg-rose-400/10', text: 'text-[var(--status-error)]' },
  ok: { box: 'border-emerald-400/25 bg-emerald-400/[0.06]', text: 'text-[var(--status-success)]' },
}

function EmptyStateIcon({ icon, size }: { icon: NodeEmptyStateIcon; size: number }) {
  switch (icon) {
    case 'loader':
      return <Loader2 size={size} className="animate-spin" aria-hidden />
    case 'pause':
      return <PauseCircle size={size} aria-hidden />
    case 'alert':
      return <AlertTriangle size={size} aria-hidden />
    case 'ban':
      return <Ban size={size} aria-hidden />
    case 'skip':
      return <SkipForward size={size} aria-hidden />
    case 'check':
      return <CheckCircle2 size={size} aria-hidden />
    case 'image':
      return <ImageOff size={size} aria-hidden />
    case 'clock':
    default:
      return <Clock size={size} aria-hidden />
  }
}

export interface NodeEmptyStateProps extends ResolveNodeEmptyStateArgs {
  /** 失败原因（failed 时「查看错误」展开显示；缺省则不渲染该动作） */
  errorMessage?: string
  /** 紧凑单行样式（节点卡片内） */
  compact?: boolean
  /** 容器宽度（widget 区按组件声明宽度对齐） */
  width?: number
  /** 最小高度：替换定高 widget 时保持卡片尺寸不跳动 */
  minHeight?: number
  className?: string
  testId?: string
  /** 调用方追加的动作按钮（如「显示参数」开关） */
  children?: ReactNode
}

/**
 * 节点空态渲染：图标 + 状态文案（i18n）+ 可选「查看错误」折叠 + 调用方动作。
 * 传 `hasOutput` 时本组件自行判断是否需要渲染（返回 null）。
 */
export function NodeEmptyState({
  status,
  pending,
  hasOutput,
  mediaError,
  errorMessage,
  compact = false,
  width,
  minHeight,
  className = '',
  testId = 'node-empty-state',
  children,
}: NodeEmptyStateProps) {
  const { t } = useTranslation()
  const [errorOpen, setErrorOpen] = useState(false)
  const spec = resolveNodeEmptyState({ status, pending, hasOutput, mediaError })
  if (!spec) return null

  const tone = TONE_STYLES[spec.tone]
  const expandable = !!spec.errorAction && !!errorMessage
  const textSize = compact ? 'text-[10px]' : 'text-[11px]'
  const showError = expandable && errorOpen

  return (
    <div
      data-testid={testId}
      data-empty-variant={spec.variant}
      className={`flex flex-col gap-1 rounded-lg border px-2 py-1.5 ${tone.box} ${className}`}
      style={{
        ...(width ? { width } : {}),
        ...(minHeight ? { minHeight } : {}),
      }}
    >
      <div className={`flex items-center gap-1.5 ${tone.text}`}>
        <span className="flex-shrink-0">
          <EmptyStateIcon icon={spec.icon} size={compact ? 11 : 12} />
        </span>
        <span className={`${textSize} truncate`} title={t(spec.textKey)}>
          {t(spec.textKey)}
        </span>
        <span className="ml-auto flex items-center gap-2 flex-shrink-0">
          {expandable && (
            <button
              type="button"
              className={`${textSize} underline underline-offset-2 opacity-80 hover:opacity-100 pointer-events-auto`}
              onClick={(e) => {
                e.stopPropagation()
                setErrorOpen((v) => !v)
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {showError ? t('canvas.emptyState.hideError') : t('canvas.emptyState.viewError')}
            </button>
          )}
          {children}
        </span>
      </div>
      {/* 展开的失败原因：与卡片顶部摘要条同源（errorMessage），这里给全文不截断 */}
      {showError && (
        <div
          data-testid={`${testId}-error`}
          className={`${textSize} whitespace-pre-wrap break-all leading-snug text-[var(--status-error)]`}
        >
          {errorMessage}
        </div>
      )}
    </div>
  )
}

export default NodeEmptyState
