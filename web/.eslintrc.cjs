/**
 * ESLint 配置（ESLint 8.57 legacy config；用 .cjs 固定 CommonJS 语义）。
 *
 * 设计口径：
 * - 只做「语法 + React Hooks + TS 推荐集」这一层的护栏，**不做 type-aware**
 *   （`parserOptions.project`）——type-aware 会把 `tsc --noEmit` 已经覆盖一整遍的
 *   类型规则再跑一次，耗时从秒级涨到分钟级；类型正确性交给 `npm run build` 里的 tsc。
 * - 必须是 `react-hooks/rules-of-hooks=error` + `react-hooks/exhaustive-deps=warn`
 *   （历史护栏是空转的：本文件直到 2026-12 才存在，`npm run lint` 之前 0 文件被检查）。
 * - 规则目标：`error` 保持 0；`warning` 走 lint 脚本里的 `--max-warnings` 预算。
 */
module.exports = {
  root: true,
  env: { browser: true, es2020: true, node: true },
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: true },
  },
  settings: {
    react: { version: 'detect' },
  },
  plugins: ['@typescript-eslint', 'react-hooks', 'react-refresh'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:react-hooks/recommended',
  ],
  ignorePatterns: [
    'dist',
    'node_modules',
    'coverage',
    // 本地度量落盘（审计脚本产物），不是源码
    '.tmp-audit',
  ],
  rules: {
    // React Hooks：规则正确性硬约束（error），依赖列表完整性交给 warn 提示。
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'warn',

    // 组件文件里导出非组件值是本仓库的常见形态（工具函数、常量、类型），
    // 该规则在 .ts 文件上恒误报，且 HMR 粒度收益不大 → 关闭。
    'react-refresh/only-export-components': 'off',

    // TS 已开启 noUnusedLocals/noUnusedParameters，重复规则只保留为 warn。
    '@typescript-eslint/no-unused-vars': [
      'warn',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
    ],
    // 本仓库 any 计数为 0（见 canvas-audit-quality），保持零容忍。
    '@typescript-eslint/no-explicit-any': 'error',
    // 允许显式声明非空断言（仓库既有 26 处，多为已知非空场景）。
    '@typescript-eslint/no-non-null-assertion': 'off',
    // 空接口/空对象类型在 API 类型定义里是合法表达，交给 tsc 判断。
    '@typescript-eslint/no-empty-interface': 'off',
  },
  overrides: [
    {
      // 测试文件：宽松处理 mock / 测试内局部变量。
      files: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/__tests__/**/*.{ts,tsx}'],
      env: { node: true },
      rules: {
        '@typescript-eslint/no-unused-vars': [
          'warn',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
        ],
        // `// @ts-nocheck` 是测试脚手架的既有约定（vi.mock 的模块形状与源码类型
        // 必然不一致，为 mock 补类型没有收益）。生产代码里仍然禁止。
        '@typescript-eslint/ban-ts-comment': [
          'error',
          {
            'ts-nocheck': false,
            'ts-ignore': 'allow-with-description',
            'ts-expect-error': 'allow-with-description',
          },
        ],
      },
    },
    {
      // ⚠️ 临时豁免（下一批删除）：`features/workflow-canvas/**` 正被并行分支修改，
      // 本批不改动该目录，其存量风格违规（安全 ASI 的 `;(` 前缀、正则里的多空格）
      // 在这里降级为关闭，避免整批 lint 红掉。违规清单见这批的 conclusion，
      // 待 canvas 分支合并后删除本 override 并原地修掉。
      files: ['src/features/workflow-canvas/**'],
      rules: {
        'no-extra-semi': 'off',
        'no-regex-spaces': 'off',
      },
    },
  ],
}
