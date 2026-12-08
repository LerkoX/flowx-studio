// LOD 状态上色：低缩放时节点子树被 content-visibility 跳过，状态只剩容器 class
// 能表达（index.css 的 [data-zoom-low='1'] 规则按 class 上色）。
// 用户 2026-12-07：「工作流失败和运行中的节点只有边缘一点点的颜色，看不到」。
import { describe, it, expect } from 'vitest'
import { nodeStatusClass } from '@/utils/nodeStatusClass'

describe('nodeStatusClass（LOD 占位块状态上色）', () => {
  it('画布四态各自映射到专属 class', () => {
    expect(nodeStatusClass('running')).toBe('st-running')
    expect(nodeStatusClass('success')).toBe('st-success')
    expect(nodeStatusClass('failed')).toBe('st-failed')
    expect(nodeStatusClass('skipped')).toBe('st-skipped')
    expect(nodeStatusClass('idle')).toBe('st-idle')
  })

  it('回放态的其余取值回退 idle（不得被误染成运行/失败色）', () => {
    for (const status of ['pending', 'paused', 'cancelled', '', 'unknown', 'RUNNING']) {
      expect(nodeStatusClass(status), status).toBe('st-idle')
    }
  })
})
