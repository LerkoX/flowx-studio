import { memo, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { NodeWidgetHandle, NodeWidgetMount, NodeWidgetProps } from '@/types/nodeWidget'
import { BoundedCache } from '@/services/boundedCache'
import NodeEmptyState, { resolveNodeEmptyState } from '@/components/NodeEmptyState'
import type { NodeEmptyStateVariant } from '@/components/NodeEmptyState'

/**
 * ModuleNodeWidget — 节点自定义 UI 组件宿主（module 模式）。
 *
 * 加载节点包携带的单文件 JS bundle（GET /api/v1/nodes/:id/ui/<entry>），
 * 在容器 div 上调用其 mount(el, props)，props 变化时调 update(props)，
 * 卸载时调 unmount()。bundle 格式不限制：
 *   - ESM：默认导出 mount 函数
 *   - IIFE/UMD：加载后调用 window.FlowXNodeWidget.define(mount) 注册
 * 加载或运行出错时显示警示条，不影响节点卡片其余部分。
 *
 * 空态口径（E2E round4）：节点**没有输出**且已进入终态（失败/取消/跳过/成功无产出）时，
 * 宿主用 `NodeEmptyState` 统一渲染「当前真实状态」的文案（i18n），不再让插件各自
 * 写死「等待执行…」——那种文案在失败节点上与卡片顶部的错误摘要直接矛盾。
 * 需要继续编辑参数时可点「显示参数」把插件本体放出来（一次性开关，不持久化）。
 */

// 模块级加载缓存（有界 LRU）：同一 bundle URL 只加载一次（画布上同包多实例共享）。
// URL 带 ?v=updatedAt，节点包每更新一次就多一个键，故必须有上限 + 淘汰（audit §1.4）
const MODULE_CACHE_LIMIT = 50
const moduleCache = new BoundedCache<string, Promise<NodeWidgetMount>>(MODULE_CACHE_LIMIT)

// 同一底层 bundle（忽略 ?v= 查询串）的旧版本条目在当前版本入缓存时清掉：
// 已挂载组件的 mount 由组件自身持有，删缓存项不影响它，只是不再长期驻留旧模块
function pruneOtherVersions(url: string) {
  const base = url.split('?')[0]
  for (const key of moduleCache.keys()) {
    if (key !== url && key.split('?')[0] === base) moduleCache.delete(key)
  }
}

// 序列化加载队列：IIFE 通过全局槽位注册 mount，并发加载会串扰，故串行执行
let loadQueue: Promise<NodeWidgetMount> | null = null

declare global {
  interface Window {
    FlowXNodeWidget?: { define: (mount: NodeWidgetMount) => void }
    __flowxPendingWidget?: NodeWidgetMount | null
  }
}

function ensureGlobalRegistry() {
  if (!window.FlowXNodeWidget) {
    window.FlowXNodeWidget = {
      define(mount: NodeWidgetMount) {
        window.__flowxPendingWidget = mount
      },
    }
  }
}

function loadScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`failed to load script: ${url}`))
    document.head.appendChild(script)
  })
}

async function doLoad(url: string): Promise<NodeWidgetMount> {
  ensureGlobalRegistry()
  window.__flowxPendingWidget = null

  let mod: Record<string, unknown> | null = null
  try {
    // ESM 与 IIFE/UMD 均可作为 module 导入（后者仅执行副作用、无导出）
    mod = (await import(/* @vite-ignore */ url)) as Record<string, unknown>
  } catch {
    // 少数 bundle 语法无法作为 module 解析，回退到 script 标签加载
    await loadScript(url)
  }

  const fromExport = typeof mod?.default === 'function' ? (mod.default as NodeWidgetMount) : null
  const mount = fromExport || window.__flowxPendingWidget || null
  window.__flowxPendingWidget = null

  if (!mount) {
    throw new Error('widget bundle has no default export and did not call FlowXNodeWidget.define()')
  }
  return mount
}

export function loadWidgetBundle(url: string): Promise<NodeWidgetMount> {
  const cached = moduleCache.get(url)
  if (cached) return cached
  const prev: Promise<unknown> = loadQueue || Promise.resolve()
  const promise = prev.catch(() => undefined).then(() => doLoad(url))
  loadQueue = promise
  moduleCache.set(url, promise)
  pruneOtherVersions(url)
  // 失败时清除缓存，允许后续重试
  promise.catch(() => moduleCache.delete(url))
  return promise
}

/** 构造节点 UI bundle 的加载 URL（v 参数用于缓存破坏，通常传节点 updatedAt） */
export function buildWidgetUrl(nodeDbId: string, entry: string, version?: string): string {
  const v = version ? `?v=${encodeURIComponent(version)}` : ''
  return `/api/v1/nodes/${nodeDbId}/ui/${entry}${v}`
}

interface ModuleNodeWidgetProps {
  /** bundle 加载 URL，见 buildWidgetUrl */
  url: string
  width: number
  height: number
  widgetProps: NodeWidgetProps
  /** 节点失败原因（与卡片顶部错误摘要同源）：失败空态的「查看错误」展开显示 */
  errorMessage?: string
  /** 画布正在执行而本节点尚未轮到（此时 status 仍是 idle）：空态按「已排队」文案 */
  pending?: boolean
  /** 仅供测试注入 bundle 加载器（生产一律用内置 loadWidgetBundle） */
  loader?: (url: string) => Promise<NodeWidgetMount>
}

/**
 * 终态空态：这些状态下节点不可能再产出内容，插件本体渲染的「等待执行…」类文案
 * 一定是错的 → 由宿主空态直接替代插件（可用「显示参数」手动放回插件）。
 *
 * 只取「负向终态」（失败/取消/跳过）：卡片已是红/灰终态，插件占位文案在此时
 * 最具误导性。`successEmpty`（成功但零输出）不在此列——成功的节点上插件可能
 * 仍在展示参数派生的媒体（如 load-* 类节点的原图），宁可保留插件，只在插件
 * 确实什么都没渲染时由宿主兜底（见 hostEmpty）。
 * 活跃态（idle/pending/running/paused）同理不替代：插件在展示进度、预览帧或参数编辑器。
 */
const TERMINAL_EMPTY_VARIANTS: NodeEmptyStateVariant[] = ['failed', 'cancelled', 'skipped']

/** 节点是否真的产出了内容（空字符串/undefined 不算产出） */
function hasRealOutput(outputs: Record<string, string> | undefined | null): boolean {
  if (!outputs) return false
  return Object.values(outputs).some((v) => v !== undefined && v !== null && String(v) !== '')
}

// 视口门控的预加载余量：距视口边缘 300px 时就开始挂载，滚动/缩放时不会有可见的
// 「先空白后出现」闪动；但离屏更远的 widget（大图里绝大多数）不挂载
const VIEWPORT_ROOT_MARGIN = '300px'

/**
 * props 指纹（perf P-14）：旧实现每次 render 对整份 widgetProps 做 JSON.stringify——
 * outputs/params/paramSources 里的运行时值可达数 KB，预览期每帧都要序列化一次。
 * 改为「基本类型按值 + 引用类型按引用」的定长数组：
 * - store / 节点 data 的更新都是不可变写入（换新对象），引用变化即内容变化；
 * - 若某个 widget 直接原地改 props 内的对象，指纹会漏判（约定：不可变写入）。
 */
function propsSignature(p: NodeWidgetProps): unknown[] {
  const exec = p.execution
  return [
    p.nodeId,
    p.nodeRef,
    p.status,
    p.inputs,
    p.outputs,
    p.params,
    p.paramSources,
    p.onParamsChange ?? null,
    p.preview?.url ?? null,
    p.preview?.progress ?? null,
    p.preview?.jobId ?? null,
    p.media,
    p.theme,
    p.locale,
    exec?.id ?? null,
    exec?.status ?? null,
    exec?.durationMs ?? null,
    exec?.startedAt ?? null,
    exec?.completedAt ?? null,
    exec?.errorMessage ?? null,
    exec?.errorNodeId ?? null,
    exec?.metadata ?? null,
  ]
}

function sameSignature(a: unknown[] | null, b: unknown[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

const ModuleNodeWidgetInner = ({
  url,
  width,
  height,
  widgetProps,
  errorMessage,
  pending,
  loader,
}: ModuleNodeWidgetProps) => {
  const { t } = useTranslation()
  // height<=0：自适应高度模式——容器不定高，由组件内容撑开（节点外壳随内容自适应）
  const autoHeight = !height || height <= 0
  const wrapRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<NodeWidgetHandle | null>(null)
  const propsRef = useRef(widgetProps)
  propsRef.current = widgetProps
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // 宿主侧探测：插件挂载成功但一个节点都没渲染（bundle 空实现 / 内部媒体全部失败）
  const [hostEmpty, setHostEmpty] = useState(false)
  // 终态空态下用户手动放回插件本体（编辑参数用；切换节点/状态后重置）
  const [showWidget, setShowWidget] = useState(false)
  // 重试序号：>0 时给 bundle URL 追加 _retry= 参数。Chrome 会把动态 import 的
  // 失败按 URL 缓存到页面生命周期结束（module map），ESM bundle 也无法靠
  // <script> 标签兜底恢复（export 语句按 classic script 解析必报语法错），
  // 因此重试必须换 URL 才能绕开失败缓存（曾致整页组件加载失败后只能刷新页面）
  const [retryNonce, setRetryNonce] = useState(0)
  const autoRetryRef = useRef(0)

  // 节点当前的空态（null = 有输出可展示，不该出空态）：状态 → 文案映射见
  // NodeEmptyState（单一事实来源，含 i18n 中英双语）
  const emptyState = resolveNodeEmptyState({
    status: widgetProps.status,
    pending,
    hasOutput: hasRealOutput(widgetProps.outputs),
    mediaError: hostEmpty,
  })
  // 终态空态直接替代插件本体（插件此时只会渲染自己的「等待执行…」类占位）
  const replaceWidget =
    !!emptyState && !showWidget && TERMINAL_EMPTY_VARIANTS.includes(emptyState.variant)

  // url 变化（节点包更新换了 ?v=）时重置重试状态
  useEffect(() => {
    autoRetryRef.current = 0
    setRetryNonce(0)
  }, [url])

  // ── 视口门控（perf P-13）─────────────────────────────────────────────────
  // 大图里 50~200 个媒体/3D widget 全部常驻会持续抢主线程与 GPU（示例 widget 在
  // mount 后即启动 rAF + setInterval 网络轮询）。这里用 IntersectionObserver 判断
  // 「是否在视口附近」，不在时不挂载 widget（卸载走已有的 unmount 清理），改渲染
  // **等尺寸**占位块——尺寸必须精确，否则节点 measured 变化会触发整图重排抖动。
  // 环境无 IntersectionObserver（jsdom 老版本/特殊宿主）时退化为「始终挂载」。
  // 自适应高度组件（height<=0，由内容撑开节点）**不门控**：卸载后无法预知它应有的
  // 高度，占位高度只能瞎猜——猜错会改变节点 measured → 触发整图重排抖动（P-5 的坑）。
  // 这类组件通常也轻量（列表/文本），真正的重头（3D/视频/画布）都声明了固定高度
  const gated = !autoHeight
  const [inView, setInView] = useState(
    () => !gated || typeof IntersectionObserver === 'undefined',
  )
  useEffect(() => {
    if (!gated || typeof IntersectionObserver === 'undefined') return
    const el = wrapRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        if (entry) setInView(entry.isIntersecting)
      },
      { rootMargin: VIEWPORT_ROOT_MARGIN },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [gated])
  const active = !gated || inView

  // 挂载：url 变化时重新加载并挂载（?v= 缓存破坏使重新导入后 url 变化）
  useEffect(() => {
    let cancelled = false
    setError(null)
    setLoading(true)

    // 不在视口附近：不挂载（再次进入视口时重新挂载，走 moduleCache 里的已加载 bundle）
    if (!active) return
    // 终态空态替代插件：不加载也不挂载（用户点「显示参数」后本 effect 重跑）
    if (replaceWidget) {
      setLoading(false)
      setHostEmpty(false)
      return
    }
    // 捕获宿主节点：门控切换时 React 可能复用同一个 div（type 相同）并把 ref 置空，
    // cleanup 里再读 containerRef 会拿不到节点，widget 自己插进容器的 DOM 就清不掉了
    const hostEl = containerRef.current

    const effectiveUrl =
      retryNonce > 0 ? url + (url.includes('?') ? '&' : '?') + '_retry=' + retryNonce : url
    const load = loader ?? loadWidgetBundle
    load(effectiveUrl)
      .then((mount) => {
        if (cancelled || !containerRef.current) return
        try {
          handleRef.current = mount(containerRef.current, propsRef.current) || {}
          autoRetryRef.current = 0
          setLoading(false)
        } catch (err) {
          console.error('[ModuleNodeWidget] mount failed:', err)
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[ModuleNodeWidget] load failed:', err)
        // 自动重试两次（1.5s / 4s）：失败多为 server 重启/网络抖动等瞬时故障；
        // 自动重试期间保持 loading 态，成功即恢复，不再永久卡在错误条
        if (autoRetryRef.current < 2) {
          autoRetryRef.current += 1
          const delay = autoRetryRef.current === 1 ? 1500 : 4000
          setTimeout(() => {
            if (!cancelled) setRetryNonce((n) => n + 1)
          }, delay)
          return
        }
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })

    return () => {
      cancelled = true
      try {
        handleRef.current?.unmount?.()
      } catch (err) {
        console.error('[ModuleNodeWidget] unmount failed:', err)
      }
      handleRef.current = null
      // 组件未正确清理时兜底清空容器
      if (hostEl) hostEl.innerHTML = ''
    }
  }, [url, retryNonce, active, loader, replaceWidget])

  // 插件挂载后一个 DOM 周期都没渲染内容 → 宿主空态兜底（bundle 空实现 / 媒体源
  // 全抹）。不解析插件内部结构，只看容器里有没有节点，守住「插件内容对 Studio 不透明」。
  useEffect(() => {
    if (!active || replaceWidget || loading || error) {
      setHostEmpty(false)
      return
    }
    const el = containerRef.current
    if (!el) return
    const timer = setTimeout(() => {
      const alive = el.isConnected !== false
      setHostEmpty(alive && el.childElementCount === 0 && !el.textContent?.trim())
    }, 500)
    return () => clearTimeout(timer)
  }, [active, replaceWidget, loading, error, url, widgetProps.status, widgetProps.outputs])

  // 节点状态变化（尤其回到活跃态）时收起手动展开的插件，回到宿主空态口径
  useEffect(() => {
    setShowWidget(false)
  }, [widgetProps.status, widgetProps.nodeId])

  // 数据推送：props 内容变化时调用组件的 update()
  // 用轻量指纹代替「整份 props 的 JSON.stringify」（P-14）：预览期每帧都要重算，
  // 而 outputs/params/paramSources 的体积可达数 KB。onParamsChange 是函数，
  // 指纹里按「有无」编入（只读/可写切换正是靠它表达）
  const prevSigRef = useRef<unknown[] | null>(null)
  useEffect(() => {
    const next = propsSignature(widgetProps)
    const unchanged = sameSignature(prevSigRef.current, next)
    prevSigRef.current = next
    if (unchanged) return
    if (!handleRef.current?.update) return
    try {
      handleRef.current.update(propsRef.current)
    } catch (err) {
      console.error('[ModuleNodeWidget] update failed:', err)
    }
  }, [widgetProps, active])

  // 已卸载（视口外）时只渲染等尺寸占位，不显示错误条（避免占位尺寸与实际不一致）
  if (active && error) {
    return (
      <div
        ref={wrapRef}
        className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-rose-500/10 border border-rose-500/20"
        style={{ width }}
      >
        <AlertTriangle size={12} className="text-rose-400 flex-shrink-0" />
        <span className="text-[10px] text-rose-300/80 truncate" title={error}>
          {t('canvas.widgetLoadFailed')}: {error}
        </span>
        <button
          className="text-[10px] text-rose-300 underline underline-offset-2 flex-shrink-0 hover:text-rose-200"
          onClick={() => {
            autoRetryRef.current = 0
            setRetryNonce((n) => n + 1)
          }}
        >
          {t('canvas.widgetRetry')}
        </button>
      </div>
    )
  }

  // 视口外占位：尺寸与挂载态完全一致（只对定高组件门控），保证滚出/滚入视口
  // 不改变节点 measured（尺寸变化会触发整图重排）
  const placeholderHeight = height

  // 宿主空态：「显示参数」开关（终态空态下插件被替代时给用户留的编辑入口）
  const paramsToggle = (
    <button
      type="button"
      className="text-[10px] underline underline-offset-2 opacity-80 hover:opacity-100 pointer-events-auto"
      onClick={(e) => {
        e.stopPropagation()
        setShowWidget((v) => !v)
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {showWidget ? t('canvas.emptyState.hideParams') : t('canvas.emptyState.showParams')}
    </button>
  )
  // 状态→文案全部由 NodeEmptyState 统一给出（i18n，中英双语）；此处只决定摆在哪：
  // - 终态（failed/cancelled/skipped/successEmpty）→ 替代插件本体（插件只会画自己的占位）
  // - 插件渲染为空（hostEmpty：bundle 空实现/媒体源抹）→ 宿主兜底
  // 活跃态（idle/pending/running/paused）不介入：插件在展示进度、预览帧或参数编辑器
  const showEmptyState =
    active &&
    !!emptyState &&
    (TERMINAL_EMPTY_VARIANTS.includes(emptyState.variant) || hostEmpty)
  const emptyStateNode =
    showEmptyState && emptyState ? (
      <NodeEmptyState
        testId="node-widget-empty-state"
        status={widgetProps.status}
        pending={pending}
        hasOutput={false}
        mediaError={hostEmpty}
        errorMessage={errorMessage}
        width={width}
        minHeight={autoHeight ? undefined : height}
        compact
      >
        {paramsToggle}
      </NodeEmptyState>
    ) : null

  return (
    // 宿主容器的 overflow:hidden 是防溢出安全网：节点包 widget 运行时 mount() 会用
    // cssText 整体覆盖容器内联样式（写入自己的 height:100%/overflow:auto 等），
    // 所以不能依赖容器自身样式约束内容——内容无论多高都被裁在本卡片声明占位内，
    // 绝不外溢盖住画布上相邻节点/分组框（真机实测：load-video 声明 620px、实际内容
    // 1076px，溢出 456px 遮挡下方节点）。autoHeight（height<=0）语义不变：不定高、
    // 不裁剪，由内容撑开。
    <div
      className="relative"
      ref={wrapRef}
      style={autoHeight ? { width } : { width, height, overflow: 'hidden' }}
    >
      {active ? (
        // 非 autoHeight 时给定高基（height:100% + minHeight:0）：widget 运行时 mount
        // 会往容器写 height:100%，但百分比高度需要一个显式定高的父级才能解析——
        // 没有这个定高基时百分比失效，内容按实际高度撑开并外溢（溢出链第 3 层）。
        // 有了定高基，超高内容在本卡片内部滚动（widget 自带 overflow:auto），而非外溢。
        <div
          className="node-widget-content flex flex-col gap-1"
          style={autoHeight ? undefined : { height: '100%', minHeight: 0 }}
        >
          {/* 终态空态（失败/取消/跳过/成功无产出）：宿主文案替代插件占位，
              避免插件写死的「等待执行…」与卡片顶部错误摘要矛盾（E2E round4）。
              用户点「显示参数」后空态改为置于插件上方，真相始终在前。 */}
          {emptyStateNode}
          {!replaceWidget && (
            <div
              ref={containerRef}
              // nodrag/nowheel：防止组件内的拖拽/滚轮被 React Flow 画布接管
              className="nodrag nowheel rounded-lg overflow-hidden"
              style={autoHeight ? { width, height: 'auto', minHeight: 40 } : { width, height }}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
            />
          )}
        </div>
      ) : (
        <div
          data-widget-gated="1"
          aria-hidden
          className="rounded-lg bg-white/[0.02] border border-white/5"
          style={{ width, height: placeholderHeight }}
        />
      )}
      {active && loading && !replaceWidget && (
        <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-white/[0.03] border border-white/5 pointer-events-none">
          <Loader2 size={18} className="animate-spin text-white/30" />
        </div>
      )}
    </div>
  )
}

const ModuleNodeWidget = memo(ModuleNodeWidgetInner)
ModuleNodeWidget.displayName = 'ModuleNodeWidget'

export default ModuleNodeWidget
