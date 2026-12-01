import { memo, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { NodeWidgetHandle, NodeWidgetMount, NodeWidgetProps } from '@/types/nodeWidget'
import { BoundedCache } from '@/services/boundedCache'

/**
 * ModuleNodeWidget — 节点自定义 UI 组件宿主（module 模式）。
 *
 * 加载节点包携带的单文件 JS bundle（GET /api/v1/nodes/:id/ui/<entry>），
 * 在容器 div 上调用其 mount(el, props)，props 变化时调 update(props)，
 * 卸载时调 unmount()。bundle 格式不限制：
 *   - ESM：默认导出 mount 函数
 *   - IIFE/UMD：加载后调用 window.FlowXNodeWidget.define(mount) 注册
 * 加载或运行出错时显示警示条，不影响节点卡片其余部分。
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
}

const ModuleNodeWidget = memo(({ url, width, height, widgetProps }: ModuleNodeWidgetProps) => {
  const { t } = useTranslation()
  // height<=0：自适应高度模式——容器不定高，由组件内容撑开（节点外壳随内容自适应）
  const autoHeight = !height || height <= 0
  const containerRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<NodeWidgetHandle | null>(null)
  const propsRef = useRef(widgetProps)
  propsRef.current = widgetProps
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // 重试序号：>0 时给 bundle URL 追加 _retry= 参数。Chrome 会把动态 import 的
  // 失败按 URL 缓存到页面生命周期结束（module map），ESM bundle 也无法靠
  // <script> 标签兜底恢复（export 语句按 classic script 解析必报语法错），
  // 因此重试必须换 URL 才能绕开失败缓存（曾致整页组件加载失败后只能刷新页面）
  const [retryNonce, setRetryNonce] = useState(0)
  const autoRetryRef = useRef(0)

  // url 变化（节点包更新换了 ?v=）时重置重试状态
  useEffect(() => {
    autoRetryRef.current = 0
    setRetryNonce(0)
  }, [url])

  // 挂载：url 变化时重新加载并挂载（?v= 缓存破坏使重新导入后 url 变化）
  useEffect(() => {
    let cancelled = false
    setError(null)
    setLoading(true)

    const effectiveUrl =
      retryNonce > 0 ? url + (url.includes('?') ? '&' : '?') + '_retry=' + retryNonce : url
    loadWidgetBundle(effectiveUrl)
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
      if (containerRef.current) containerRef.current.innerHTML = ''
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, retryNonce])

  // 数据推送：props 内容变化时调用组件的 update()
  // 注意 onParamsChange 是函数、JSON.stringify 会丢弃它，但预览/编辑模式切换
  // 正是通过它的有无表达（只读/可写），必须显式编入 key，否则切换后组件收不到 update
  const propsKey =
    JSON.stringify(widgetProps) + (widgetProps.onParamsChange ? '|rw' : '|ro')
  useEffect(() => {
    if (!handleRef.current?.update) return
    try {
      handleRef.current.update(propsRef.current)
    } catch (err) {
      console.error('[ModuleNodeWidget] update failed:', err)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propsKey])

  if (error) {
    return (
      <div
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

  return (
    <div className="relative" style={autoHeight ? { width } : { width, height }}>
      <div
        ref={containerRef}
        // nodrag/nowheel：防止组件内的拖拽/滚轮被 React Flow 画布接管
        className="nodrag nowheel rounded-lg overflow-hidden"
        style={autoHeight ? { width, height: 'auto', minHeight: 40 } : { width, height }}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      />
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-white/[0.03] border border-white/5 pointer-events-none">
          <Loader2 size={18} className="animate-spin text-white/30" />
        </div>
      )}
    </div>
  )
})

ModuleNodeWidget.displayName = 'ModuleNodeWidget'

export default ModuleNodeWidget
