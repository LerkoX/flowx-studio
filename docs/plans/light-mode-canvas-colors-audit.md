# 浅色模式画布配色审查报告

> 只读探查产物（2026-11-30）。结论：主题体系本身（CSS 变量 + tailwind `white→--color-ink` 翻转）设计完整，
> 画布大面积文字/底色在浅色下**能正确翻转**；问题集中在**硬编码深色色值 / SVG 内联色不走变量 /
> 已定义的浅色变量无人使用**三类。下列每个问题均给出文件、行号、根因与保守修法（不动深色观感）。

---

## ① 主题体系总览

**切换机制**：`<html data-theme="dark|light">` 属性切换（非 class、非 tailwind `dark:`）。

| 环节 | 文件 | 说明 |
|---|---|---|
| 主题写入 | `web/src/components/SystemPreferencesEffect.tsx:15-30` | `dark/light/system` → `document.documentElement.dataset.theme`；system 跟随 `prefers-color-scheme` |
| 初始值 | `web/index.html:2` | `<html lang="zh-CN" data-theme="dark">`（首帧默认深色） |
| 色板定义 | `web/src/index.css:9-51`（dark）/ `:53-88`（light） | 双分支 CSS 变量：`--color-ink`、`--color-panel`、`--brand-*`、`--status-*`、`--text-*`、`--bg-*`、`--border-*`、`--canvas-glow`、`--canvas-dots`、`--minimap-mask`、`--node-surface` |
| tailwind 桥接 | `web/tailwind.config.js:8-14` | **核心巧思**：`white` 映射为 `rgb(var(--color-ink) / <alpha-value>)`——所有 `text-white/xx`、`bg-white/xx`、`border-white/xx` 在浅色下自动变深色；另有 `panel`（随主题翻转的实色面板）与 `on-accent`（恒纯白） |
| JS 侧读取 | `web/src/utils/theme.ts` `getCurrentTheme()` | 读 `data-theme`，供 widget props 与条件逻辑使用 |
| widget 主题 | `GlowNode.tsx:227` 订阅 `systemSettings.theme` 触发重渲染；`widgetProps.theme = getCurrentTheme()` 透传给节点自定义 UI | 契约类型见 `templates/node-widget/src/contract.ts:54`（**写死 `theme: 'dark'`**，见问题 P2-6） |

**关键推论**：
- 凡走 tailwind `*-white/*` 工具类的颜色，浅色下自动正确翻转（画布上大部分文字属此类，无问题）。
- **`black` 未做映射**：`bg-black/xx`、`border-black/xx` 两主题下都是黑色。
- **内联 SVG 属性/样式字符串**（`fill="rgba(255,255,255,…)"`、`stroke=…`）**不经过 tailwind，永不翻转**。
- `--status-running/success/error/idle` 在 `index.css` 里**已定义浅色加深变体**（`:65-68`），但全仓库无任何组件引用它们——组件用的都是硬编码深色 hex（问题 P1-1 的根源）。
- `tailwind.config.js:20-25` 的 `status.*` token 同样是深色值且**无人使用**（死配置）。
- `docs/05-frontend.md:545`「theme：当前主题（固定为 'dark'）」已过时（见 P2-7）。

---

## ② 画布配色清单（元素 → 文件:行 → 当前值）

### 画布底
| 元素 | 位置 | 当前值 | 浅色表现 |
|---|---|---|---|
| 画布渐变底 | `web/src/index.css:174-178` `.canvas-background` | `var(--canvas-glow) + var(--bg-gradient)` | ✅ 双分支齐备 |
| 点阵网格 | `WorkflowCanvas.tsx:1255` `<Background color>` | `var(--canvas-dots)`（light: `rgba(15,23,42,0.08)`） | ✅ |
| React Flow 内置默认 | 打包 css 内 `.react-flow`（light 默认）/ `.react-flow.dark` | 未加 `dark` class，走 light 默认 | ✅（自定义节点/边不依赖它） |

### 节点卡片（GlowNode，`web/src/components/GlowNode.tsx`）
| 元素 | 行 | 当前值 | 浅色表现 |
|---|---|---|---|
| 卡片底色 | 324 | `bg-[var(--node-surface)]`（light: `rgba(229,232,235,0.96)`） | ✅ |
| 卡片边框 | 324/326 | `border-white/10`、`selected: border-white/30` | ✅ 随 `--color-ink` 翻转 |
| 标题文字 | 387 | `text-white/90` | ✅ 翻转 |
| 实例 ID 标签 | 407 | `bg-white/5 border-white/10 text-white/35` | ✅ 翻转 |
| 描述文字 | 438 | `text-white/40` | ✅ 翻转 |
| 顶部彩色条/图标底 | 350/367 | `accentColor`（`#6366f1`/`#a855f7`，`WorkflowCanvas.tsx:397` 注入） | ✅ 两主题皆宜 |
| 概览模式文字阴影 | 399、427 | `textShadow: '0 1px 6px rgba(0,0,0,0.85)'` | ⚠️ 深色文字+黑影发糊（P2-1） |
| **状态徽章（文字/边/底）** | 91-96 定义、449-458 使用 | 硬编码 hex：`idle #94a3b8 / running #22d3ee / success #34d399 / failed #fb7185 / skipped #64748b` | ❌ 浅底上低对比（P1-1） |
| **执行器徽章** | 100-104 定义、464-476 使用 | 硬编码：warning `#fbbf24` / docker `#38bdf8` / local `#94a3b8` / 其他 `#a78bfa` | ❌ 浅灰底上发白（P1-2） |
| 输出不完整徽章 | 484-487 | `text-amber-300`（`#fcd34d`）on `bg-amber-400/10` | ❌ 浅底近不可读（P1-3） |
| 状态色点描边 | 376 | `border-black/40` | ✅ 可接受（浅底下黑描边仍起分隔作用） |
| 连接点 Handle | 359、516 | `!bg-white/20 !border-white/30` | ✅ 翻转 |
| 运行/失败光晕 | 341-344 + `index.css` `.node-neon-ring/.node-neon-halo` | 青/紫/玫红霓虹 | ✅ 亮色系浅底仍可见 |

### 连线（GradientEdge，`web/src/components/GradientEdge.tsx`）
| 元素 | 行 | 当前值 | 浅色表现 |
|---|---|---|---|
| **未执行连线 stroke** | 88 | `rgba(255,255,255,0.32)`（内联 SVG，不翻转） | ❌ **白线浅底≈不可见**（P0-1） |
| **未执行箭头 fill** | 99-104 | `rgba(255,255,255,0.55)` | ❌ 同上（P0-1） |
| 已流过连线 | 89、103 | `rgba(52,211,153,0.72/0.8)` | ⚠️ 浅底偏淡但可见（随 P1-1 一并加深） |
| 失败连线 | 90、99 | `rgba(251,113,133,0.88/0.9)` | ⚠️ 可见，建议随主题加深 |
| 运行中渐变 | 126-127 | `#22d3ee → #a855f7` | ✅ |
| **条件标签（loop 回环）** | 188-194 | `text-amber-300` on `bg-amber-400/10` + `border-amber-400/40` | ❌ 浅底近不可读（P1-3） |

### 小地图 / 控件（WorkflowCanvas.tsx）
| 元素 | 行 | 当前值 | 浅色表现 |
|---|---|---|---|
| **MiniMap 节点色** | 1281-1288 | 硬编码深色状态 hex 表 | ⚠️ 可见但未用浅色变体（P1-1 同源） |
| MiniMap 遮罩 | 1290 | `var(--minimap-mask)` | ✅ |
| MiniMap 遮罩描边 | 1291 | `rgba(34,211,238,0.85)` | ✅ |
| Controls 按钮 | 1264-1268 + `index.css:191-209` | `var(--node-surface)` + `rgb(var(--color-ink)/0.6)` | ✅ |

### 分组框（GroupFrames，`web/src/features/workflow-canvas/GroupFrames.tsx`）
| 元素 | 行 | 当前值 | 浅色表现 |
|---|---|---|---|
| 框体边/底 | 94-98 | `rgba(PALETTE,0.35)` / 渐变 `0.14→0.07` | ✅ 彩色系两主题皆宜 |
| **标题药丸底色** | 130 | `background: 'rgba(10,12,24,0.9)'`（硬编码深夜蓝） | ❌ 浅画布上悬浮深色药丸，观感突兀（P0-3） |
| 标题文字 | 129 | `rgba(PALETTE,0.95)` | ✅（配深底可读；换浅底后需同步加深，见修法） |

### 画布页浮层（相邻组件）
| 元素 | 位置 | 当前值 | 浅色表现 |
|---|---|---|---|
| **参数全屏编辑覆盖层** | `WorkflowConfigPanel.tsx:326` | `bg-[#06080f]/[0.97]`（硬编码近黑）+ 内部 `text-white/60`（翻转为深色字） | ❌ **深底+深字不可读**（P0-2） |
| **输出查看弹层** | `OutputExplorer.tsx:149` | `bg-[#14161c]`（硬编码深灰蓝）+ `text-white/80` | ❌ 同上（P0-2） |
| 执行上下文栏 | `ExecutionContextBar.tsx:127-128` | `bg-panel/95` | ✅ 翻转 |
| 「执行中」文字 | `ExecutionContextBar.tsx:80` | `text-cyan-400`（`#22d3ee`） | ❌ 浅底低对比（P1-4） |
| 状态徽章组 | `ExecutionContextBar.tsx:187-193`、`WorkflowConfigPanel.tsx:516-520` | `text-{emerald,rose,cyan,violet,amber,slate}-400` | ⚠️ 浅底偏淡（P1-4） |
| 配置面板参数徽章 | `WorkflowConfigPanel.tsx:218、223、608` | `text-amber-400` / `text-cyan-400` / **`text-cyan-300`**（`#67e8f9`） | ❌ cyan-300 浅底近不可读（P1-4） |
| 暂停按钮 | `WorkflowCanvasPage.tsx:236` | `text-amber-300` | ❌（P1-3） |
| 日志输出块 | `LogViewer.tsx:349` | `bg-black/30` + `text-white/70` | ⚠️ 浅底下呈脏灰块（P2-2） |
| 节点测试输出块 | `NodeTestPanel.tsx:312、318、338` | `bg-black/30` + 彩色文字 | ⚠️ 终端风格深块保留可读，但 338 行 `text-white/50` 翻转为深字压深底（P2-3） |
| 遮罩层（各弹窗） | 多处 `bg-black/60` | 压暗 scrim | ✅ 两主题语义一致，**不改** |

### 流水线列表缩略图（WorkflowThumbnail，`web/src/components/WorkflowThumbnail.tsx`，迷你画布同源问题）
| 元素 | 行 | 当前值 | 浅色表现 |
|---|---|---|---|
| **节点标题文字** | 431 | `fill="rgba(255,255,255,0.85)"`（节点底色是 `var(--node-surface)`，浅色下变白灰） | ❌ **白字浅底不可见**（P0-4） |
| 节点描边 | 422 | `stroke="rgba(255,255,255,0.12)"` | ❌ 浅底不可见（P0-4） |
| 终端节点 | 408-409 | `fill/stroke` 白色系 | ❌ 浅底不可见（P0-4） |
| 状态色点 | 426 | `#94a3b8` 硬编码 | ⚠️（P1-1 同源） |
| **缩放按钮** | 456-457 | `bg-black/40` + `text-white/60`（文字翻转为深色→深底深字） | ❌（P0-4） |
| 容器底色 | 302 | `bg-black/20`（节点已翻浅色，底子仍压黑） | ⚠️ 观感反转不一致（P2-4） |
| 连线渐变/分组框 | 328-329、368-377 | 青紫渐变 / 彩色 rgba | ✅ |

---

## ③ 浅色模式问题列表（按严重度排序）

### P0 — 功能受损（看不见/不可读）
| # | 问题 | 位置 | 根因 |
|---|---|---|---|
| P0-1 | 未执行连线与箭头在浅画布上≈不可见 | `GradientEdge.tsx:88、99-104` | 内联 SVG 色值硬编码白色 rgba，不走 `--color-ink` 翻转 |
| P0-2 | 全屏覆盖层深底+深色翻转文字=不可读 | `WorkflowConfigPanel.tsx:326`（`bg-[#06080f]/[0.97]`）、`OutputExplorer.tsx:149`（`bg-[#14161c]`） | 硬编码深色底；内部文字用 `text-white/*` 在浅色下翻成深色 |
| P0-3 | 分组标题药丸是悬浮深黑块 | `GroupFrames.tsx:130`（`rgba(10,12,24,0.9)`） | 硬编码深夜蓝底 |
| P0-4 | 流水线缩略图：节点白字/白描边/终端节点在浅底不可见；缩放按钮深底深字 | `WorkflowThumbnail.tsx:431、422、408-409、456-457` | SVG 内联白色不翻转 + `bg-black/*` 不翻转 |

### P1 — 对比度差（能看但费劲/不协调）
| # | 问题 | 位置 | 根因 |
|---|---|---|---|
| P1-1 | 状态色全部用深色主题 hex：`#22d3ee/#34d399/#fb7185/#94a3b8` 在浅灰节点面上对比度 ~1.5-2.5:1 | `GlowNode.tsx:91-96`、`WorkflowCanvas.tsx:1281-1288`（MiniMap）、`WorkflowThumbnail.tsx:426`、`GradientEdge.tsx:89-90,99-104` | **`index.css` 已备好浅色变体 `--status-*`（`#0891b2/#059669/#e11d48/#64748b`）但无人引用**；组件硬编码 |
| P1-2 | 执行器徽章 `#fbbf24/#38bdf8/#94a3b8` 浅底发白 | `GlowNode.tsx:100-104` | 硬编码深色主题色 |
| P1-3 | 琥珀文字 `text-amber-300`（#fcd34d）浅底近不可读 | `GradientEdge.tsx:192`、`GlowNode.tsx:486`、`WorkflowCanvasPage.tsx:236` | tailwind 彩阶无主题适配 |
| P1-4 | 青/绿文字 `text-cyan-300/400`、`text-emerald-400` 等浅底低对比 | `ExecutionContextBar.tsx:80、187-193`，`WorkflowConfigPanel.tsx:218、223、516-520、608` | 同上；`text-cyan-300`（#67e8f9）最差 |

### P2 — 观感/一致性问题
| # | 问题 | 位置 | 说明 |
|---|---|---|---|
| P2-1 | 概览模式文字阴影 `rgba(0,0,0,0.85)` 压在浅色下的深色文字上发糊 | `GlowNode.tsx:399、427` | 阴影色未随主题翻转 |
| P2-2 | 日志输出块 `bg-black/30` 浅底下呈脏灰补丁 | `LogViewer.tsx:349` | `black` 未映射 |
| P2-3 | 测试输出块 338 行 `text-white/50`（翻深）压 `bg-black/30`（不翻） | `NodeTestPanel.tsx:338` | 深字压深底 |
| P2-4 | 缩略图容器 `bg-black/20` 与已翻浅的节点底色观感反转 | `WorkflowThumbnail.tsx:302` | 建议改为随主题变量 |
| P2-5 | `tailwind.config.js:20-25` `status.*` token 为深色死配置 | `tailwind.config.js` | 无人使用；如启用应改为引用变量 |
| P2-6 | widget 契约 `theme: 'dark'` 类型写死，实际会传 `'light'` | `templates/node-widget/src/contract.ts:54` | 类型错误（`web/src/types/nodeWidget.ts:109` 已是 `'dark' | 'light'`，模板契约滞后） |
| P2-7 | 文档过时 | `docs/05-frontend.md:545` | 「theme 固定为 dark」已不再成立 |

---

## ④ 逐条修复方案（保守，深色模式观感零变化）

**通用原则**：新颜色一律走 `index.css` 双分支 CSS 变量；SVG 内联色用 `var(--…)`（SVG `fill/stroke` 支持 CSS 变量）；JS 里需要 hex 拼接 alpha 的地方按 `getCurrentTheme()` 取双份色板（`GlowNode` 已订阅主题，改动安全）。

### P0-1 连线（`web/src/index.css` + `web/src/components/GradientEdge.tsx`）
`index.css` 新增变量（dark 分支保持现值，light 加深）：
```css
:root, :root[data-theme='dark'] {
  --edge-idle: rgba(255,255,255,0.32);
  --edge-idle-arrow: rgba(255,255,255,0.55);
  --edge-traversed: rgba(52,211,153,0.72);
  --edge-failed: rgba(251,113,133,0.88);
}
:root[data-theme='light'] {
  --edge-idle: rgba(15,23,42,0.30);
  --edge-idle-arrow: rgba(15,23,42,0.50);
  --edge-traversed: rgba(5,150,105,0.75);   /* emerald-600 */
  --edge-failed: rgba(225,29,72,0.85);      /* rose-600 */
}
```
`GradientEdge.tsx:88-104`：`idleColor`/`arrowFill` 等改为 `'var(--edge-idle)'`、`'var(--edge-idle-arrow)'`、`'var(--edge-traversed)'`、`'var(--edge-failed)'`（stroke/fill 直接吃 CSS 变量，无需 JS 订阅主题）。

### P0-2 覆盖层底色
- `WorkflowConfigPanel.tsx:326`：`bg-[#06080f]/[0.97]` → `bg-panel/[0.97]`（panel 浅色下为纯白）。
- `OutputExplorer.tsx:149`：`bg-[#14161c]` → `bg-panel`。

### P0-3 分组标题药丸（`GroupFrames.tsx:129-131`）
- `background: 'rgba(10,12,24,0.9)'` → `background: 'var(--node-surface)'`；
- 浅色下标题文字 `rgba(color,0.95)` 偏亮，建议文字色同步用变量：新增 `--group-title-text: rgba(<palette>)` 成本高，保守做法：框 PALETTE 不变，标题文字在浅色下降为 `rgba(color,0.95)`→ 直接 `rgb(color)` 全不透明并配合浅底即可读（深色下 `var(--node-surface)` 深底+全饱和彩色文字同样可读，观感近似现状）。最低改动方案即只换 background 一行，文字不动（彩色 0.95 在浅灰底可读性可接受）。

### P0-4 缩略图（`WorkflowThumbnail.tsx`）
- 431：`fill="rgba(255,255,255,0.85)"` → `fill="var(--text-primary)"`；
- 422：`stroke="rgba(255,255,255,0.12)"` → `stroke="var(--border-subtle)"`；
- 408-409：终端节点 `fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.25)"` → `fill="var(--bg-card)" stroke="var(--border-subtle)"`；
- 456-457 缩放按钮：`bg-black/40 … text-white/60 hover:bg-black/60` → `bg-[var(--node-surface)] border border-white/15 text-white/60 hover:bg-white/10`（文字继续走翻转，底随主题）；
- （P2-4 顺带）302：`bg-black/20` → `bg-[var(--bg-panel)]`。

### P1-1 状态色统一走变量
`index.css` 的 `--status-*` 浅色变体已存在，直接启用：
- `WorkflowCanvas.tsx:1281-1288` MiniMap `nodeColor`：hex 表改为 `{ idle:'var(--status-idle)', running:'var(--status-running)', success:'var(--status-success)', failed:'var(--status-error)', skipped:'#64748b' }`（fill 支持 var）；
- `GlowNode.tsx:91-96` `statusConfig`：因存在 `${config.color}40` hex 拼接（449-458），改法为双份色板：`const light = getCurrentTheme()==='light'`，浅色取 `{ idle:'#64748b', running:'#0891b2', success:'#059669', failed:'#e11d48', skipped:'#64748b' }`，深色保持现值（组件 227 行已订阅主题会重渲染）；
- `GradientEdge` 已随 P0-1 用变量解决；`WorkflowThumbnail.tsx:426` 色点 → `fill="var(--status-idle)"`。

### P1-2 执行器徽章（`GlowNode.tsx:100-104`）
与 P1-1 同一双份色板机制，浅色取值：`warning #d97706`（amber-600）/ `docker #0284c7`（sky-600）/ `local #64748b`（slate-500）/ 默认 `#7c3aed`（violet-600）；深色不动。

### P1-3 / P1-4 琥珀/青色文字
`index.css` 新增两个语义变量：
```css
:root, :root[data-theme='dark'] { --warn-text:#fcd34d; --info-text:#22d3ee; }
:root[data-theme='light']       { --warn-text:#b45309; --info-text:#0e7490; } /* amber-700 / cyan-700 */
```
替换点（`text-amber-300`→`text-[var(--warn-text)]`，`text-cyan-300/400`→`text-[var(--info-text)]`）：
- `GradientEdge.tsx:192`、`GlowNode.tsx:486`、`WorkflowCanvasPage.tsx:236`
- `ExecutionContextBar.tsx:80`；徽章组 `ExecutionContextBar.tsx:187-193`、`WorkflowConfigPanel.tsx:516-520` 中的 `text-*-400` 建议统一换为 `text-[var(--status-*)]` 变量版本（与 P1-1 同色族）；`WorkflowConfigPanel.tsx:218（amber）、223/608（cyan）` 同法。
（`bg-*-500/15`、`border-*-500/20` 的浅底表现可接受，不动。）

### P2 余项
- P2-1（`GlowNode.tsx:399、427`）：textShadow 按主题切换：浅色 `'0 1px 4px rgba(255,255,255,0.7)'` 或浅色下省略阴影。
- P2-2（`LogViewer.tsx:349`）、P2-3（`NodeTestPanel.tsx:312、318、338`）：`bg-black/30` → `bg-white/5`（随 `--color-ink` 翻转，深色下观感近似）。
- P2-5：`tailwind.config.js` `status.*` 删除或改为 `rgb(var(--status-*) / <alpha-value>)` 形式（需先把 `--status-*` 拆为 rgb 三元组变量）。
- P2-6：`templates/node-widget/src/contract.ts:54` `theme: 'dark'` → `theme: 'dark' | 'light'`（`web/src/types/nodeWidget.ts:109` 已是 `'dark' | 'light'`，仅模板契约滞后）。
- P2-7：`docs/05-frontend.md:545` 更新为「dark | light | system，经 data-theme 生效」。

---

## 附：自查命令
```bash
# 内联硬编码白/深色（不随主题翻转的高危写法）
grep -rn "rgba(255,255,255\|rgba(10,\|bg-\[#0\|bg-\[#1\|bg-black/" web/src --include="*.tsx"
# 深色主题 hex 状态色
grep -rn "#22d3ee\|#34d399\|#fb7185\|#94a3b8\|#fbbf24\|#38bdf8" web/src --include="*.tsx"
```
