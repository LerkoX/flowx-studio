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
    // worktree 里 node_modules 通常是软链（.flowx/worktrees/* 开发流）：
    // 默认 resolve 会把模块解析到软链的 realpath（主仓目录，位于 vite root 之外），
    // 于是 elkjs worker 的 `?url` 导入被 `Denied ID` 拒绝，10 个画布套件整体 0 test 假失败。
    // 打开 preserveSymlinks 后按符号链接路径解析，套件恢复正常；node_modules 是真目录时无副作用。
    preserveSymlinks: true,
  },
})
