import type { ReactNode } from 'react'
import { motion } from 'framer-motion'

/**
 * 右侧面板 / 移动端抽屉的 tab 内容容器。
 *
 * 这里**刻意不用** `AnimatePresence mode="wait"`：
 *
 * 1. `mode="wait"` 必须等旧内容的退出动画播完才会挂载新内容；在退出期间
 *    AnimatePresence 渲染的是它上一次提交的**旧 React 元素快照**（props / children
 *    都是旧的）。于是 tab 高亮（由实时状态驱动）已经切换，内容区却还停在旧内容上。
 * 2. 真机事故（E2E）：直接按 URL 打开 `/canvas/351?execution=2163` 或在回放态 F5，
 *    「日志」tab 高亮但内容区永远是「流水线参数」，点其他 tab 只换高亮不换内容。
 *    根因是 key 在极短时间内连变两次（编辑态 params → 回放态过渡 key
 *    `playback-params` → `playback-logs`）：中间那个 key 被 AnimatePresence 记成
 *    「退出中」，而它的退出动画再没机会跑完（这是 framer-motion 的已知脆弱路径，
 *    与项目历史上 layoutId + AnimatePresence 卡死同源），于是永久卡死。
 *    现在 key 在渲染期一次算定（见 WorkflowCanvasPage 的 activeTab），同时不再依赖
 *    「退出完成」回调——内容永远等于当前 key 的 children。
 * 3. 动效保留：keyed 重挂载做入场淡入 + 轻微上移；退出淡出被放弃（视觉上几乎无感，
 *    换来的是「内容一定跟着 tab 走」这个硬保证）。
 */
export default function AnimatedTabContent({
  contentKey,
  className,
  children,
}: {
  /** 内容标识（tab + 模式）：变化即重挂载并播入场动画 */
  contentKey: string
  className?: string
  children: ReactNode
}) {
  return (
    <motion.div
      key={contentKey}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      className={className}
    >
      {children}
    </motion.div>
  )
}
