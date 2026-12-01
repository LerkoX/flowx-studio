import { defineConfig } from 'vitest/config'
import fs from 'fs'
import path from 'path'

// node_modules 在部分工作环境下是指向仓库外的软链（如 git worktree 共享依赖）：
// vite 的 fs 白名单按 realpath 判定，软链目标不在 root 下时会拒绝加载
// （典型报错 `Denied ID …/node_modules/elkjs/lib/elk-worker.min.js?url`）。
// 这里把 node_modules 的真实路径一并加入白名单，保证 `npm test` 在软链环境下可跑。
function nodeModulesRealPath(): string | null {
  try {
    return fs.realpathSync(path.resolve(__dirname, 'node_modules'))
  } catch {
    return null
  }
}

const realNodeModules = nodeModulesRealPath()

export default defineConfig({
  test: {
    environment: 'jsdom',
  },
  server: realNodeModules
    ? { fs: { allow: [path.resolve(__dirname, '.'), realNodeModules] } }
    : undefined,
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
