import { create } from 'zustand'
import type { NodeDefinition } from '@/types/node'
import { getNodes, deleteNode } from '@/services/nodeService'

interface NodeState {
  nodes: NodeDefinition[]
  searchQuery: string
  selectedTags: string[]
  selectedLanguage: string | null
  selectedNodeType: 'all' | 'code' | 'image'
  isLoading: boolean

  // Actions
  setSearchQuery: (query: string) => void
  setSelectedTags: (tags: string[]) => void
  setSelectedLanguage: (lang: string | null) => void
  setSelectedNodeType: (type: 'all' | 'code' | 'image') => void
  removeNode: (nodeId: string) => void
  loadNodes: () => Promise<void>
  deleteNode: (nodeId: string) => Promise<void>

  // Filtered nodes
  getFilteredNodes: () => NodeDefinition[]
  getAllTags: () => string[]
  getAllLanguages: () => string[]
}

export const useNodeStore = create<NodeState>((set, get) => ({
  nodes: [],
  searchQuery: '',
  selectedTags: [],
  selectedLanguage: null,
  selectedNodeType: 'all',
  isLoading: false,

  setSearchQuery: (query) => set({ searchQuery: query }),

  setSelectedTags: (tags) => set({ selectedTags: tags }),

  setSelectedLanguage: (lang) => set({ selectedLanguage: lang }),

  setSelectedNodeType: (type) => set({ selectedNodeType: type }),

  removeNode: (nodeId) => set((state) => ({
    nodes: state.nodes.filter((n) => n.id !== nodeId),
  })),

  loadNodes: async () => {
    set({ isLoading: true })
    try {
      // 后端默认 page_size=20，节点数超过一页时画布会因匹配不到
      // 第 2 页及以后的节点包定义而不显示自定义 UI，这里循环拉取全部分页
      const all: NodeDefinition[] = []
      let page = 1
      const pageSize = 100
      for (;;) {
        const response = await getNodes({ page, page_size: pageSize })
        if (response.code !== 200 || !response.data) break
        all.push(...response.data.items)
        if (all.length >= response.data.total || response.data.items.length === 0) break
        page++
      }
      // 后端返回的 id 是 number，前端类型是 string
      const nodes = all.map((item: NodeDefinition) => ({
        ...item,
        id: String(item.id),
      }))
      set({ nodes, isLoading: false })
    } catch {
      set({ isLoading: false })
    }
  },

  deleteNode: async (nodeId) => {
    // 删除失败直接抛出，由页面层 toast 展示错误
    await deleteNode(nodeId)
    set((state) => ({
      nodes: state.nodes.filter((n) => n.id !== nodeId),
    }))
  },

  getFilteredNodes: () => {
    const state = get()
    return state.nodes.filter((node) => {
      // Search filter
      if (state.searchQuery) {
        const query = state.searchQuery.toLowerCase()
        const matchName = node.name.toLowerCase().includes(query)
        const matchDisplayName = node.displayName?.toLowerCase().includes(query)
        const matchDesc = node.description?.toLowerCase().includes(query)
        if (!matchName && !matchDisplayName && !matchDesc) return false
      }

      // Tag filter
      if (state.selectedTags.length > 0) {
        const nodeTags = node.tags || []
        const hasTag = state.selectedTags.some((tag) => nodeTags.includes(tag))
        if (!hasTag) return false
      }

      // Language filter
      if (state.selectedLanguage && node.language !== state.selectedLanguage) {
        return false
      }

      // Node type filter
      if (state.selectedNodeType !== 'all' && node.nodeType !== state.selectedNodeType) {
        return false
      }

      return true
    })
  },

  getAllTags: () => {
    const tags = new Set<string>()
    get().nodes.forEach((node) => {
      node.tags?.forEach((tag) => tags.add(tag))
    })
    return Array.from(tags)
  },

  getAllLanguages: () => {
    const languages = new Set<string>()
    get().nodes.forEach((node) => {
      if (node.language) languages.add(node.language)
    })
    return Array.from(languages)
  },
}))
