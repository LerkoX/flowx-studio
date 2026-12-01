import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// 依赖分包：只把「确定属于某一层」的重量级依赖单独切块。
//
// 注意不能用对象写法（{ xyflow: ['@xyflow/react'] }）：对象写法会把该包
// **以及它的全部依赖**整体并进同名 chunk。@xyflow/react 依赖 zustand /
// use-sync-external-store，而 zustand 是首屏（列表页）store 的同步依赖
// ——结果 entry 静态 import 整个 xyflow chunk，列表页白付 176KB（gz 57KB）。
//
// 函数写法逐个模块判定：@xyflow 只收自己；zustand 等共享状态库另立小 chunk
// （实测 5.0KB / gz 1.9KB），首屏只付这一小块。
const VENDOR_CHUNKS: Array<{ name: string; test: (id: string) => boolean }> = [
  {
    name: 'react-vendor',
    test: (id) => /node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|@remix-run)\//.test(id),
  },
  {
    name: 'framer-motion',
    test: (id) => /node_modules\/(framer-motion|motion-dom|motion-utils)\//.test(id),
  },
  {
    // 共享状态库：zustand 是首屏 store 的同步依赖，必须和 @xyflow 分开——
    // 否则 Rollup 会把它并进 xyflow chunk，让 entry 静态 import 整个画布库
    name: 'state-vendor',
    test: (id) => /node_modules\/(zustand|use-sync-external-store)\//.test(id),
  },
  {
    // 画布渲染库：仅工作流画布页使用，保持独立以便路由懒加载时按需下载
    name: 'xyflow',
    test: (id) => id.includes('node_modules/@xyflow/'),
  },
]

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          for (const chunk of VENDOR_CHUNKS) {
            if (chunk.test(id)) return chunk.name
          }
          return
        },
      },
    },
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'zustand', 'framer-motion', '@xyflow/react'],
    force: true,
  },
  server: {
    port: 8089,
    open: false,
    host: '0.0.0.0',
    allowedHosts: true,
    hmr: false,
  },
})
