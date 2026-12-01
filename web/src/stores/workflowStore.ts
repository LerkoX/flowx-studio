import { create } from 'zustand'
import type { Workflow, WorkflowParam, NodeRuntimeData } from '@/types/workflow'
import yaml from 'js-yaml'

interface WorkflowState {
  currentWorkflow: Workflow | null
  workflows: Workflow[]
  nodeStatuses: Record<string, string>
  // 节点完成时间戳（客户端收到 node_complete 的时间），用于判断运行中节点的
  // 哪条入边真正触发了本轮执行（循环图中区分正向边与回边）
  nodeCompletedAt: Record<string, number>
  // 节点本轮启动前的上次完成时间（node_start 时从 nodeCompletedAt 快照）
  nodePrevCompletedAt: Record<string, number>
  params: Record<string, WorkflowParam>
  nodeRuntimeData: Record<string, NodeRuntimeData>
  // 画布节点全局收缩/展开信号：collapsed 为目标状态，tick 单调递增。
  // 节点组件以 tick 变化为触发（初值 0 不触发，保持各自默认展开态），
  // 本地单独展开/收起覆盖在下次全局信号时被重置
  nodesCollapsed: boolean
  nodesCollapseTick: number
  setNodesCollapsed: (collapsed: boolean) => void
  setCurrentWorkflow: (workflow: Workflow | null) => void
  addWorkflow: (workflow: Workflow) => void
  updateNodeStatus: (nodeId: string, status: string) => void
  setNodeStatuses: (
    statuses: Record<string, string>,
    timestamps?: {
      completedAt: Record<string, number>
      prevCompletedAt?: Record<string, number>
    },
  ) => void
  syncParamsFromYAML: (yamlConfig: string) => void
  updateParam: (key: string, value: string | number | boolean | object) => void
  /** 全量替换节点实例的参数绑定（写回 yamlConfig 中该节点的 config.params；{} 清空） */
  updateNodeParams: (nodeId: string, params: Record<string, string>) => void
  setNodeRuntimeData: (nodeId: string, data: Partial<NodeRuntimeData>) => void
  resetNodeRuntimeData: () => void
}

// YAML 写回统一选项：lineWidth:-1 不折行（默认 80 列会折行，diff 抖动）、
// noRefs:true 不生成锚点（&a/*a 让人看不懂），与 WorkflowConfigPanel 的保存口径一致
const YAML_DUMP_OPTIONS: yaml.DumpOptions = { lineWidth: -1, noRefs: true }

// Param 面板未保存编辑的「运行前冲刷」句柄（模块级，与节点参数的 pendingParamsFlush 同款）。
// 面板输入落在组件本地 state，只有「保存」/自动保存才写回 store+YAML；运行读的是 store 里的值，
// 不冲刷就会「改了 seed 立刻点运行，跑的却是上一次的 seed」。面板在 dirty 时注册，页面运行前 await。
let pendingParamPanelFlush: (() => Promise<void>) | null = null

/** 注册/注销 Param 面板的未保存编辑冲刷器（null 表示无挂起编辑） */
export function setParamPanelFlush(fn: (() => Promise<void>) | null): void {
  pendingParamPanelFlush = fn
}

/** 冲刷 Param 面板未保存的编辑（无挂起编辑时立即返回） */
export async function flushParamPanelEdits(): Promise<void> {
  if (pendingParamPanelFlush) await pendingParamPanelFlush()
}

function parseParamValue(v: unknown): { value: unknown; description?: string } {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>
    if ('value' in obj) {
      return {
        value: obj.value,
        description: obj.description as string | undefined,
      }
    }
  }
  return { value: v }
}

export const useWorkflowStore = create<WorkflowState>((set) => ({
  currentWorkflow: null,
  workflows: [],
  // 初始为空：节点状态与运行时数据完全由执行驱动（SSE 事件 / 回放同步），
  // 无执行时画布所有节点保持 idle
  nodeStatuses: {},
  nodeCompletedAt: {},
  nodePrevCompletedAt: {},
  params: {},
  nodeRuntimeData: {},
  nodesCollapsed: false,
  nodesCollapseTick: 0,

  setNodesCollapsed: (collapsed) =>
    set((state) => ({
      nodesCollapsed: collapsed,
      nodesCollapseTick: state.nodesCollapseTick + 1,
    })),

  setCurrentWorkflow: (workflow) => set({ currentWorkflow: workflow }),

  addWorkflow: (workflow) => set((state) => ({
    workflows: [...state.workflows, workflow],
  })),

  updateNodeStatus: (nodeId, status) => set((state) => {
    if (status === 'running') {
      // 本轮启动：快照上次完成时间，供入边判断本轮前驱
      return {
        nodeStatuses: { ...state.nodeStatuses, [nodeId]: status },
        nodePrevCompletedAt: {
          ...state.nodePrevCompletedAt,
          [nodeId]: state.nodeCompletedAt[nodeId] ?? 0,
        },
      }
    }
    // 循环迭代中上游已终结节点会被跳过并再次触发 node_complete（无对应 node_start）；
    // 仅真实运行（running → 终态）才刷新完成时间，否则跳过事件会污染入边高亮判断
    if (state.nodeStatuses[nodeId] !== 'running') {
      return { nodeStatuses: { ...state.nodeStatuses, [nodeId]: status } }
    }
    return {
      nodeStatuses: { ...state.nodeStatuses, [nodeId]: status },
      nodeCompletedAt: { ...state.nodeCompletedAt, [nodeId]: Date.now() },
    }
  }),

  // 整体重置状态（新执行开始/切换历史执行）时默认清空时间戳，
  // 画布高亮在无时间戳数据时回退为「目标节点运行即亮」。
  // 选中历史执行时只播种 completedAt（不播种 prevCompletedAt）：
  // running 节点的前驱必定先于它启动前完成，播种 startedAt 会让入边全灭
  setNodeStatuses: (statuses, timestamps) => set({
    nodeStatuses: statuses,
    nodeCompletedAt: timestamps?.completedAt ?? {},
    nodePrevCompletedAt: timestamps?.prevCompletedAt ?? {},
  }),

  syncParamsFromYAML: (yamlConfig: string) => {
    try {
      const doc = yaml.load(yamlConfig) as Record<string, unknown> | undefined
      if (!doc || !doc.Param) {
        set({ params: {} })
        return
      }
      const paramMap = doc.Param as Record<string, unknown>
      const params: Record<string, WorkflowParam> = {}
      for (const [key, val] of Object.entries(paramMap)) {
        const parsed = parseParamValue(val)
        params[key] = {
          key,
          value: parsed.value as string | number | boolean | object,
          description: parsed.description,
          originalValue: parsed.value as string | number | boolean | object,
        }
      }
      set({ params })
    } catch {
      set({ params: {} })
    }
  },

  updateParam: (key, value) => {
    set((state) => {
      const param = state.params[key]
      if (!param) return state

      const updatedParams = {
        ...state.params,
        [key]: { ...param, value },
      }

      // Sync back to YAML if workflow exists
      const workflow = state.currentWorkflow
      if (workflow) {
        try {
          const doc = yaml.load(workflow.yamlConfig) as Record<string, unknown> | undefined
          if (doc && doc.Param) {
            const paramMap = doc.Param as Record<string, unknown>
            const existing = parseParamValue(paramMap[key])
            if (existing.description) {
              paramMap[key] = {
                value,
                description: existing.description,
              }
            } else {
              paramMap[key] = value
            }
            const newYaml = yaml.dump(doc, YAML_DUMP_OPTIONS)
            const updatedWorkflow = { ...workflow, yamlConfig: newYaml }
            return {
              params: updatedParams,
              currentWorkflow: updatedWorkflow,
              workflows: state.workflows.map((w) =>
                w.id === workflow.id ? updatedWorkflow : w
              ),
            }
          }
        } catch {
          // ignore YAML parse errors
        }
      }

      return { params: updatedParams }
    })
  },

  updateNodeParams: (nodeId, params) => {
    set((state) => {
      const workflow = state.currentWorkflow
      if (!workflow) return state
      try {
        const doc = yaml.load(workflow.yamlConfig) as Record<string, unknown> | undefined
        if (!doc || typeof doc !== 'object') return state
        const nodes = (doc.Nodes || doc.nodes) as Record<string, unknown> | undefined
        const nodeDef = nodes?.[nodeId] as Record<string, unknown> | undefined
        if (!nodeDef || typeof nodeDef !== 'object') return state
        const config = { ...((nodeDef.config as Record<string, unknown>) ?? {}) }
        if (Object.keys(params).length > 0) {
          config.params = params
        } else {
          delete config.params
        }
        nodeDef.config = config
        const newYaml = yaml.dump(doc, YAML_DUMP_OPTIONS)
        const updatedWorkflow = { ...workflow, yamlConfig: newYaml }
        return {
          currentWorkflow: updatedWorkflow,
          workflows: state.workflows.map((w) =>
            w.id === workflow.id ? updatedWorkflow : w
          ),
        }
      } catch {
        // YAML 解析失败时不改动
        return state
      }
    })
  },

  setNodeRuntimeData: (nodeId, data) => {
    set((state) => ({
      nodeRuntimeData: {
        ...state.nodeRuntimeData,
        [nodeId]: {
          ...state.nodeRuntimeData[nodeId],
          nodeId,
          ...data,
        } as NodeRuntimeData,
      },
    }))
  },

  resetNodeRuntimeData: () => set({ nodeRuntimeData: {} }),
}))
