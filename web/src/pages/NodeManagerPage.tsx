import { useState, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Search, Plus, Tag, Code, Container, Filter, X, ChevronDown, ChevronUp } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNodeStore } from '@/stores/nodeStore'
import { importNode, getNode } from '@/services/nodeService'
import { useConfirm } from '@/hooks/useConfirm'
import { toast } from '@/stores/toastStore'
import NodeCard from '@/features/node-manager/NodeCard'
import NodeImportModal from '@/features/node-manager/NodeImportModal'
import NodeDetailModal from '@/features/node-manager/NodeDetailModal'
import NodeTestPanel from '@/features/node-manager/NodeTestPanel'
import Select from '@/components/Select'
import type { NodeDefinition } from '@/types/node'

export default function NodeManagerPage() {
  const { t } = useTranslation()
  const { confirm, dialog } = useConfirm()
  // 精确选择器订阅：状态切片驱动 getFilteredNodes 等派生计算，actions 为稳定引用
  const searchQuery = useNodeStore((s) => s.searchQuery)
  const selectedTags = useNodeStore((s) => s.selectedTags)
  const selectedLanguage = useNodeStore((s) => s.selectedLanguage)
  const selectedNodeType = useNodeStore((s) => s.selectedNodeType)
  const isAdding = useNodeStore((s) => s.isAdding)
  // nodes 切片变化时重渲染，getFilteredNodes/getAllTags/getAllLanguages 在渲染期读取最新值
  useNodeStore((s) => s.nodes)
  const setSearchQuery = useNodeStore((s) => s.setSearchQuery)
  const setSelectedTags = useNodeStore((s) => s.setSelectedTags)
  const setSelectedLanguage = useNodeStore((s) => s.setSelectedLanguage)
  const setSelectedNodeType = useNodeStore((s) => s.setSelectedNodeType)
  const addNode = useNodeStore((s) => s.addNode)
  const deleteNode = useNodeStore((s) => s.deleteNode)
  const setIsAdding = useNodeStore((s) => s.setIsAdding)
  const setAddError = useNodeStore((s) => s.setAddError)
  const getFilteredNodes = useNodeStore((s) => s.getFilteredNodes)
  const getAllTags = useNodeStore((s) => s.getAllTags)
  const getAllLanguages = useNodeStore((s) => s.getAllLanguages)
  const loadNodes = useNodeStore((s) => s.loadNodes)

  // 进入节点管理页时加载节点列表（store 为内存态，刷新页面后必须重新拉取）
  useEffect(() => {
    loadNodes()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [showImportModal, setShowImportModal] = useState(false)
  const [selectedNode, setSelectedNode] = useState<NodeDefinition | null>(null)
  const [showDetailModal, setShowDetailModal] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  // 防止快速切换节点时旧请求覆盖新节点的详情数据
  const detailRequestId = useRef(0)
  const [showTestPanel, setShowTestPanel] = useState(false)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [tagSearch, setTagSearch] = useState('')

  const filteredNodes = getFilteredNodes()
  // 同名节点的不同版本合并为一个分组（一张卡片），组内保持原始顺序，排序由 NodeCard 处理
  const nodeGroups: NodeDefinition[][] = []
  const groupIndexByName = new Map<string, number>()
  for (const node of filteredNodes) {
    const index = groupIndexByName.get(node.name)
    if (index === undefined) {
      groupIndexByName.set(node.name, nodeGroups.length)
      nodeGroups.push([node])
    } else {
      nodeGroups[index].push(node)
    }
  }
  const allTags = getAllTags()
  const allLanguages = getAllLanguages()
  // 展开时按搜索词过滤标签（本地过滤）；收起时仅展示已选标签
  const tagQuery = tagSearch.trim().toLowerCase()
  const visibleTags = tagsExpanded
    ? (tagQuery ? allTags.filter((tag) => tag.toLowerCase().includes(tagQuery)) : allTags)
    : selectedTags

  const handleAddNode = async (data: { type: 'git' | 'folder'; url: string }) => {
    setIsAdding(true)
    setAddError(null)

    try {
      const response = await importNode({
        source_type: data.type,
        source_url: data.type === 'git' ? data.url : undefined,
        source_path: data.type === 'folder' ? data.url : undefined,
      })

      if (response.code === 200 && response.data) {
        const newNode = { ...response.data, id: String(response.data.id) }
        addNode(newNode as NodeDefinition)
        setShowImportModal(false)
      } else {
        setAddError(response.message || t('node.importFailed'))
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : t('node.importFailed'))
    } finally {
      setIsAdding(false)
    }
  }

  const handleViewNode = (node: NodeDefinition) => {
    // 先用列表数据打开弹窗（package 字段列表接口不回传），再拉详情补全
    setSelectedNode(node)
    setShowDetailModal(true)
    setDetailLoading(true)
    const requestId = ++detailRequestId.current
    getNode(node.id)
      .then((response) => {
        if (requestId !== detailRequestId.current) return
        if (response.code === 200 && response.data) {
          setSelectedNode({ ...response.data, id: String(response.data.id) })
        }
      })
      .catch(() => {
        // 详情拉取失败时静默降级：展示列表数据，raw tab 会提示无包配置
      })
      .finally(() => {
        if (requestId === detailRequestId.current) setDetailLoading(false)
      })
  }

  const handleTestNode = (node: NodeDefinition) => {
    setSelectedNode(node)
    setShowTestPanel(true)
  }

  const handleDeleteNode = async (nodeId: string) => {
    const ok = await confirm({
      title: t('node.deleteConfirmTitle'),
      message: t('node.deleteConfirmMessage'),
      confirmText: t('common.delete'),
      danger: true,
    })
    if (!ok) return
    try {
      await deleteNode(nodeId)
      toast.success(t('workflow.deleted'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const toggleTag = (tag: string) => {
    if (selectedTags.includes(tag)) {
      setSelectedTags(selectedTags.filter((t) => t !== tag))
    } else {
      setSelectedTags([...selectedTags, tag])
    }
  }

  const clearFilters = () => {
    setSearchQuery('')
    setSelectedTags([])
    setSelectedLanguage(null)
    setSelectedNodeType('all')
  }

  const hasFilters = searchQuery || selectedTags.length > 0 || selectedLanguage || selectedNodeType !== 'all'

  return (
    <div className="h-full flex flex-col">
      {/* 顶部工具栏 */}
      <div className="flex-shrink-0 px-6 py-4 border-b border-white/10">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h1 className="text-white/90 font-semibold text-lg">{t('node.managerTitle')}</h1>
            <p className="text-white/40 text-xs mt-1">{t('node.managerSubtitle')}</p>
          </div>
          <button
            onClick={() => setShowImportModal(true)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl
                     bg-gradient-to-br from-indigo-500 to-purple-500
                     text-on-accent text-sm font-medium
                     hover:shadow-lg hover:shadow-indigo-500/30
                     transition-all"
          >
            <Plus size={16} />
            {t('node.addNode')}
          </button>
        </div>

        {/* 搜索和筛选 */}
        <div className="flex items-center gap-3 flex-wrap">
          {/* 搜索框 */}
          <div className="relative flex-1 max-w-md">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-white/30" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('node.searchPlaceholder')}
              className="w-full pl-9 pr-4 py-2 rounded-xl bg-white/5 border border-white/10
                       text-white/90 text-sm placeholder:text-white/20
                       focus:outline-none focus:border-white/20 focus:bg-white/[0.07]
                       transition-all"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-white/30 hover:text-white/60"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* 节点类型筛选 */}
          <div className="flex items-center gap-1 bg-white/5 rounded-lg p-1">
            <button
              onClick={() => setSelectedNodeType('all')}
              className={`px-3 py-1.5 rounded-md text-xs transition-all
                ${selectedNodeType === 'all' 
                  ? 'bg-white/10 text-white' 
                  : 'text-white/40 hover:text-white/60'}`}
            >
              {t('common.all')}
            </button>
            <button
              onClick={() => setSelectedNodeType('code')}
              className={`px-3 py-1.5 rounded-md text-xs transition-all flex items-center gap-1
                ${selectedNodeType === 'code' 
                  ? 'bg-white/10 text-white' 
                  : 'text-white/40 hover:text-white/60'}`}
            >
              <Code size={12} />
              {t('node.typeCode')}
            </button>
            <button
              onClick={() => setSelectedNodeType('image')}
              className={`px-3 py-1.5 rounded-md text-xs transition-all flex items-center gap-1
                ${selectedNodeType === 'image' 
                  ? 'bg-white/10 text-white' 
                  : 'text-white/40 hover:text-white/60'}`}
            >
              <Container size={12} />
              {t('node.typeImage')}
            </button>
          </div>

          {/* 语言筛选 */}
          {allLanguages.length > 0 && (
            <Select
              value={selectedLanguage || ''}
              onChange={(v) => setSelectedLanguage(v || null)}
              options={[
                { value: '', label: t('node.allLanguages') },
                ...allLanguages.map((lang) => ({ value: lang, label: lang })),
              ]}
              className="min-w-0 flex-1 sm:flex-none sm:min-w-[130px]"
            />
          )}

          {/* 清除筛选 */}
          {hasFilters && (
            <button
              onClick={clearFilters}
              className="flex items-center gap-1 text-xs text-white/40 hover:text-white/60 
                       px-3 py-2 rounded-lg hover:bg-white/5 transition-all"
            >
              <Filter size={12} />
              {t('node.clearFilters')}
            </button>
          )}
        </div>

        {/* 标签筛选（默认收起，仅展示已选标签） */}
        {allTags.length > 0 && (
          <div className="mt-3">
            <button
              onClick={() => setTagsExpanded(!tagsExpanded)}
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs
                       text-white/40 hover:text-white/60 hover:bg-white/5 transition-all"
            >
              <Tag size={12} />
              {t('node.tagFilter')}
              {selectedTags.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300
                               border border-indigo-500/30 text-[10px]">
                  {selectedTags.length}
                </span>
              )}
              {tagsExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
            {tagsExpanded && (
              <div className="relative mt-2 max-w-xs">
                <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/30" />
                <input
                  type="text"
                  value={tagSearch}
                  onChange={(e) => setTagSearch(e.target.value)}
                  placeholder={t('node.tagSearchPlaceholder')}
                  className="w-full pl-7 pr-3 py-1.5 rounded-lg bg-white/5 border border-white/10
                           text-xs text-white/80 placeholder-white/30 outline-none
                           focus:border-indigo-500/40"
                />
              </div>
            )}
            {(tagsExpanded || selectedTags.length > 0) && (
              /* 标签可能多达上百个：容器限高 + 内部滚动，避免头部撑破视口把列表推出屏幕 */
              <div className="flex items-center gap-2 mt-2 flex-wrap max-h-40 overflow-y-auto pr-1">
                {visibleTags.map((tag) => (
                  <button
                    key={tag}
                    onClick={() => toggleTag(tag)}
                    className={`text-[11px] px-2.5 py-1 rounded-full transition-all
                      ${selectedTags.includes(tag)
                        ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
                        : 'bg-white/5 text-white/40 border border-white/10 hover:bg-white/10'
                      }`}
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 节点列表（min-h-0 保证 flex 子项可收缩，内部滚动生效） */}
      <div className="flex-1 min-h-0 overflow-y-auto p-6">
        {filteredNodes.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <div className="text-center">
              <div className="text-4xl mb-4 opacity-30">📦</div>
              <p className="text-white/40 text-sm">
                {hasFilters ? t('node.noMatchingNodes') : t('node.emptyHint')}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between mb-4">
              <span className="text-white/30 text-xs">
                {t('node.totalCount', { count: nodeGroups.length })}
              </span>
            </div>
            <motion.div 
              layout
              className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4"
            >
              <AnimatePresence mode="popLayout">
                {nodeGroups.map((versions) => (
                  <NodeCard
                    key={versions[0].name}
                    versions={versions}
                    onView={handleViewNode}
                    onTest={handleTestNode}
                    onDelete={handleDeleteNode}
                  />
                ))}
              </AnimatePresence>
            </motion.div>
          </>
        )}
      </div>

      {/* 添加节点弹窗 */}
      <NodeImportModal
        isOpen={showImportModal}
        onClose={() => setShowImportModal(false)}
        onAdd={handleAddNode}
        isAdding={isAdding}
      />

      {/* 节点详情弹窗 */}
      <NodeDetailModal
        node={selectedNode}
        isOpen={showDetailModal}
        loading={detailLoading}
        onClose={() => {
          setShowDetailModal(false)
          setSelectedNode(null)
        }}
      />

      {/* 节点测试面板 */}
      <NodeTestPanel
        node={selectedNode}
        isOpen={showTestPanel}
        onClose={() => {
          setShowTestPanel(false)
          setSelectedNode(null)
        }}
      />
      {dialog}
    </div>
  )
}
