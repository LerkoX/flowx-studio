import { useNodes, useViewport } from '@xyflow/react'
import type { ParsedGroup } from '@/utils/mermaidParser'

// 框内边距与标题栏高度（flow 坐标系）
const PAD = 32
const TITLE_H = 40

// 与节点实测尺寸未知时的占位保持一致（AutoLayout 的默认节点尺寸）
const FALLBACK_W = 220
const FALLBACK_H = 100

// 分组配色板（暗色画布）：多分组按序轮换，颜色与节点强调色同族
const PALETTE = [
  { main: '168, 85, 247' }, // 紫
  { main: '34, 211, 238' }, // 青
  { main: '52, 211, 153' }, // 绿
  { main: '251, 191, 36' }, // 琥珀
  { main: '251, 113, 133' }, // 玫红
]

/**
 * flowchart subgraph 分组的背景框覆盖层。
 *
 * 不渲染为 React Flow 节点（避免污染节点数组、干扰增量 diff/自动布局），
 * 而是按成员节点的实时位置计算包围盒，画在半透明覆盖层上：
 * - useNodes/useViewport 订阅位置与缩放变化，拖动成员节点时框自动跟随；
 * - 框体层 z-index 低于 .react-flow__renderer（4），框位于节点与边之下、背景之上；
 * - 标题层独立 z-index 5（高于节点渲染层），缩小时标题不被节点遮盖，
 *   且通过 maxWidth + ellipsis 约束在框宽以内；
 * - pointer-events: none，不拦截画布任何交互。
 */
export default function GroupFrames({ groups }: { groups: ParsedGroup[] }) {
  const nodes = useNodes()
  const { x: vx, y: vy, zoom } = useViewport()

  if (groups.length === 0) return null

  const frames = groups
    .map((g, idx) => {
      const members = nodes.filter((n) => g.nodeIds.includes(n.id))
      if (members.length === 0) return null
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const n of members) {
        const w = n.measured?.width ?? FALLBACK_W
        const h = n.measured?.height ?? FALLBACK_H
        minX = Math.min(minX, n.position.x)
        minY = Math.min(minY, n.position.y)
        maxX = Math.max(maxX, n.position.x + w)
        maxY = Math.max(maxY, n.position.y + h)
      }
      return {
        id: g.id,
        title: g.title,
        color: PALETTE[idx % PALETTE.length].main,
        x: minX - PAD,
        y: minY - PAD - TITLE_H,
        w: maxX - minX + PAD * 2,
        h: maxY - minY + PAD * 2 + TITLE_H,
      }
    })
    .filter((f): f is NonNullable<typeof f> => f !== null)

  if (frames.length === 0) return null

  // 标题屏幕坐标（相对画布容器左上角）：位于框顶部标题带内，垂直居中，
  // 与节点区域（标题带下方）完全隔离
  const titlePos = (f: (typeof frames)[number]) => ({
    x: f.x * zoom + vx + 16 * zoom,
    y: f.y * zoom + vy + (TITLE_H / 2) * zoom,
  })

  return (
    <>
      {/* 框体层：低于 .react-flow__renderer(4)，在节点/边之下、背景之上 */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 2,
        }}
      >
        {frames.map((f) => (
          <div
            key={f.id}
            style={{
              position: 'absolute',
              transform: `translate(${f.x * zoom + vx}px, ${f.y * zoom + vy}px)`,
              width: f.w * zoom,
              height: f.h * zoom,
              border: `1px solid rgba(${f.color}, 0.35)`,
              borderRadius: 14,
              // 柔和的底色 + 顶部渐亮，暗色画布上不抢节点风头
              background: `linear-gradient(180deg, rgba(${f.color}, 0.14) 0%, rgba(${f.color}, 0.07) 100%)`,
              boxShadow: `inset 0 1px 0 rgba(255,255,255,0.04), 0 0 24px rgba(${f.color}, 0.06)`,
            }}
          />
        ))}
      </div>

      {/* 标题层：高于节点渲染层(4)，缩小时标题不被节点遮盖 */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 5,
        }}
      >
        {frames.map((f) => {
          const p = titlePos(f)
          return (
            <span
              key={f.id}
              style={{
                position: 'absolute',
                transform: `translate(${p.x}px, ${p.y}px) translateY(-50%)`,
                padding: `${2 * zoom}px ${10 * zoom}px`,
                // 字号随缩放变化并钳制在 [10, 14]px，缩小时仍可读、放大时不臃肿
                fontSize: Math.min(Math.max(12 * zoom, 10), 14),
                lineHeight: 1.4,
                // 约束在框宽以内（减去左右留白），超长省略号截断
                maxWidth: Math.max(f.w * zoom - 32 * zoom, 0),
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                color: `rgba(${f.color}, 0.95)`,
                // 底色走主题变量：浅色画布上不再是悬浮深黑块（与节点卡片同底）
                background: 'var(--node-surface)',
                border: `1px solid rgba(${f.color}, 0.4)`,
                borderRadius: 999,
                whiteSpace: 'nowrap',
                userSelect: 'none',
                letterSpacing: '0.02em',
              }}
            >
              {f.title}
            </span>
          )
        })}
      </div>
    </>
  )
}
