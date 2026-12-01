/**
 * 节点自定义 UI 组件（module 模式）数据契约 — apiVersion 1。
 *
 * 节点包在 flowx.json 的 ui.entry 中声明一个预编译的单文件 JS bundle，
 * bundle 需默认导出（ESM default export）或通过 FlowXNodeWidget.define() 注册
 * 一个 mount 函数。Studio 画布在节点卡片内嵌区域调用 mount 渲染组件，
 * 并在数据变化时调用返回句柄的 update()。
 *
 * 交互能力：组件可通过 props.onParamsChange 把参数调整写回当前节点实例的
 * config.params（workflow YAML）。回放态（查看历史执行快照）下回调缺省，
 * 组件进入只读展示。除该回调外不暴露 Studio 其他能力与认证信息。
 */

/**
 * 节点状态（画布态 + 回放态的执行节点记录取值）。
 * 回放态直接播种后端执行节点记录，因此可能是 pending/paused/cancelled 等；
 * 旧版组件按 `STATUS_COLORS[status] ?? idle` 兜底即可，新增取值不影响既有渲染。
 */
export type NodeWidgetStatus =
  | 'idle'
  | 'pending'
  | 'running'
  | 'paused'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'skipped'

/**
 * 参数绑定来源信息。Studio 解析 workflow YAML 后为每个 config.params 键计算，
 * 随 props.paramSources 下发，组件可用于渲染「该值从哪来」的标注：
 * - workflow：{{ Param.xxx }} 引用流水线参数，附 paramName 与当前值 paramValue
 * - node：{{ 节点ID.字段 }} 引用上游节点输出，附节点显示名与运行时值（如有）
 * - literal：用户直接填写的字面值
 */
export interface NodeWidgetParamSource {
  kind: 'workflow' | 'node' | 'literal'
  /** kind=workflow：流水线参数名（YAML Param 区键名） */
  paramName?: string
  /** kind=workflow：流水线参数当前值（随参数面板编辑实时更新；参数未定义时缺省） */
  paramValue?: string
  /** kind=node：被引用的上游节点实例 ID */
  nodeId?: string
  /** kind=node：被引用节点的显示名（YAML Nodes.<id>.name，未设置时缺省，组件回退 nodeId） */
  nodeName?: string
  /** kind=node：引用的输出字段名 */
  field?: string
  /** kind=node：上游节点运行时输出值（执行中/回放有数据时下发，否则缺省） */
  runtimeValue?: string
}

/** 流水线执行实例的实时 metadata（来自 SSE 推送，无运行实例时为 null） */
export interface NodeWidgetExecution {
  id: string
  status: 'pending' | 'running' | 'paused' | 'success' | 'failed' | 'cancelled'
  trigger?: string
  startedAt?: string
  completedAt?: string
  durationMs?: number
  errorMessage?: string
  errorNodeId?: string
  metadata?: Record<string, unknown>
}

/** 节点实时预览帧（节点经 stdout FLOWX_PREVIEW 标记上报帧地址，Studio 中转拉帧，SSE 下发进度） */
export interface NodeWidgetPreview {
  /** 预览帧 HTTP 地址（Studio 媒体出口 /media/file，媒体不经 base64） */
  url: string
  /** 可选进度 0~1 */
  progress?: number
  /** 节点上报的不透明任务标识（语义由节点生态自定；widget 可用于构造第三方服务动作路径，如中断） */
  jobId?: string
}

export interface NodeWidgetProps {
  /** workflow 中的节点实例 ID */
  nodeId: string
  /** 节点包名 */
  nodeRef: string
  /** 节点执行状态 */
  status: NodeWidgetStatus
  /** 节点入参参数名列表 */
  inputs: string[]
  /** 节点运行时输出 */
  outputs: Record<string, string>
  /**
   * 节点实例当前的参数绑定（workflow YAML 中该节点的 config.params）。
   * 值为常量字符串或上游引用模板（如 "{{ GetWeather.city }}"），原样下发。
   */
  params: Record<string, string>
  /**
   * 各参数绑定的来源信息（键与 params 对应），Studio 解析 YAML 后下发。
   * 可选字段：旧版 Studio 不下发，组件需判空并回退到 params 原值展示。
   */
  paramSources?: Record<string, NodeWidgetParamSource>
  /**
   * 参数写回回调：传入完整的参数表（全量替换该节点的 config.params，
   * 传 {} 清空绑定），Studio 写回 workflow YAML 并持久化。
   * 回放态（执行快照）或画布预览（非编辑）模式下为 undefined，
   * 组件调用前需判空进入只读模式。
   */
  onParamsChange?: (params: Record<string, string>) => void
  /** 流水线执行实例实时 metadata；无运行实例时为 null */
  execution: NodeWidgetExecution | null
  /**
   * 节点实时预览帧（可选）：节点脚本执行中途经 stdout FLOWX_PREVIEW 标记上报
   * 帧地址（推理服务 HTTP 端点），Studio 中转拉帧，随 SSE 进度事件刷新；
   * 瞬态数据——node_complete 时清除，回放态/未执行时缺省，组件需判空。
   * url 为 Studio 媒体出口地址（/media/file，同源 cookie 认证），
   * 组件以 <img src=url> 直接渲染。节点预览 UI 由组件自行渲染（画布外壳不渲染预览）。
   */
  preview?: NodeWidgetPreview
  /**
   * 节点媒体产物（kind → Studio 媒体出口 URL）。与 preview 分开：preview 只承载
   * kind=frame（过程帧/结果帧），其它分类（如节点执行时物化的输入原图 kind=input）
   * 在这里按 kind 存放。对比控件用 media.input 作「原图」：推理服务的图像对象是
   * 内存态，GC/重启/TTL 后会 404，物化产物则随媒体缓存（72h）持久可读。
   * 可选字段：旧版 Studio 不下发，组件需判空并回退到实时代理链。
   */
  media?: Record<string, string>
  /** 当前主题 */
  theme: 'dark' | 'light'
  /** 语言环境，预留 */
  locale: string
}

/** mount 返回的控制句柄，update/unmount 均为可选 */
export interface NodeWidgetHandle {
  update?: (props: NodeWidgetProps) => void
  unmount?: () => void
}

/** 组件包默认导出的挂载函数签名 */
export type NodeWidgetMount = (
  el: HTMLElement,
  props: NodeWidgetProps
) => NodeWidgetHandle | void
