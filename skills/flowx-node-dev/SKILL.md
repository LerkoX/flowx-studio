---
name: flowx-node-dev
description: 开发 FlowX 节点包（flowx-pixelforge-nodes 仓库）。当用户要求创建/修改节点包（flowx.json + main.py + 可选 server_op.py 服务端算子 + 可选 ui/ 画布组件）、给推理服务新增算子、调试节点 UI widget、或处理插件部署/版本戳问题时使用。编排/运行已有流水线请用 flowx-studio skill。
---

# FlowX 节点开发

节点包 = 一个目录：`flowx.json`（清单，必需）+ 入口代码 + 可选 `ui/`（自定义画布组件）+ 可选 `server_op.py`（服务端算子自注册）。完整规范见 flowx-studio 仓库 `docs/11-node-package.md`，本 skill 为速查 + 实战纪律。

## 设计前置：动手前必须与用户确认两件事

1. **是否带自定义 UI**（ui/ widget）：纯参数面板够用，还是需要画布内嵌组件？
   有实时数据（预览帧/进度）或结果可视化需求时推荐带；不带 UI 的节点至少把
   关键中间信息写进 outputs（节点返回区可见）。
2. **节点粒度**：单体节点（少接线、上手快）还是细分节点链（每步可观察、
   中间产物可复用/可替换，ComfyUI 风格）？默认建议：
   - 用户明确要操作空间/需要观察中间细节 → **细分**（参照 ComfyUI 对应节点拆分：
     加载→编码→latent→采样→解码分离，中间产物用对象引用接线）
   - 细分链稳定后，可再补一个聚合节点封装常用路径（两者并存，互不冲突）
   - 拿不准就直接问用户，不要擅自做粒度决策

## 自包含节点（服务端算子自注册，flowx-inference-server）

推理服务（flowx-pixelforge）支持**节点包自带服务端算子**：节点目录放一个
`server_op.py`，节点运行时经 `flowx_client.ensure_plugin()` 自动上传注册到推理服务，
服务端无需手动部署——加能力 = 只写一个节点包。

### 算子来源分层与选型纪律（先判断该走哪层，再动手）

服务端算子有三个来源，**新增能力默认走第 3 层（自注册插件），不动服务端核心**：

1. **核心内置**：`inference-server/app/main.py` 里的 `@registry.register`（如
   `checkpoint.load` / `clip.encode` / `sample` / `vae.decode` 等基础原语）。
   只有扩展**核心原语 / 加载层 / 新对象类型**时才允许动
   `main.py`/`ops.py`/`model_manager.py`（见 inference-server/ROADMAP §1），且需方案先行
2. **镜像内置插件**：`inference-server/plugins/*.py`（preprocess / upscale / cond_latent /
   ipadapter / instantid / flux 等），随镜像部署、启动扫描注册；新增能力不要往这里加
3. **节点自注册插件**（本节）：新推理算子一律做成节点包携带 `server_op.py`，参考实现
   `nodes/detail-refine/`（SD3/Flux 全系列节点同模式）

**先查再写**：动手前 `GET /ops`（或 `curl $service_url/ops`）确认所需算子是否已存在；
已注册算子可直接用通用节点 `inference-op` 调用验证（零新代码），高频能力再补专属节点包。

### 🔴 部署纪律（最高优先级，血泪教训固化）

1. **节点/插件代码绝不 ssh 上传**——plugins.d 下的算子只能由节点运行时 `ensure_plugin`
   自注册（本地经 `deploy-nodes.sh` 全量 import → 流水线触发上传）。scp 直传插件 = 事故
   根源（无版本戳文件与自注册文件并存互相覆盖）。服务端有双重守卫：**裸名插件文件 403
   拒绝；同族旧版本 409 拒绝**。若见 409 = 有节点没重新 import，全族重导即可。
2. **改 `_common/server_ops/<fam>.py` 后必须四步全做，缺一不可**：
   ① `python3 _tools/sync-common.py`（内联拼接分发）
   ② 对**族内用到该算子的每个节点** `flowx-studio node import --type folder --path <dir> --overwrite`
      （或用 `_tools/deploy-nodes.sh <fam>` 一次全导）——只导一个，其余节点包里的旧
      `server_op.py` 会让 ensure_plugin **把旧插件重新上传**（删了又长回来）
   ③ 必要时删服务端旧插件文件
   ④ 重启服务或热加载后验证 `/ops` 版本戳
3. **plugins.d 洁癖**：同名算子"后加载生效"——上传插件文件名必须唯一且及时清理旧版，
   避免 `wan.py` vs `wan_v2.py` 静默覆盖事故。
4. **服务端框架代码（inference-server/app）允许 ssh 上传**，前置：本地先 `git commit` +
   逐文件 AST 语法校验；上传后重启服务生效。git pull 优先。
5. **所有真机测试走流水线**（workflow run），禁止 curl 直接打 /op 做游离测试——
   产物/日志/版本必须可追溯。
6. **族文件的内联 import 必须带圆括号** `from dep import (a, b)`——单导入无括号不匹配
   sync-common 的正则 → 分发副本缺内联代码 → 运行时 ImportError。

### 实现契约

- **插件契约（算子）**：`server_op.py` 定义模块级 `register(registry)`，内部用
  `@registry.register("op.name", inputs={...}, outputs={...}, description=...)` 声明算子
  （⚠️ `registry.register(...)` 返回装饰器**必须应用**到函数上：`registry.register(...)(fn)`
  或 `@` 语法——只调用不应用会出现"注册成功日志与 unknown op 并存"的灵异现象）；
  可 `from app import ops` 复用服务端核心原语（sample / vae_encode / resolve_pipe 等）
- **插件契约 v2（HTTP 端点自注册，2026-10-19 起）**：插件可选实现第二个钩子
  `register_routes(add_route)`，由节点包自带 HTTP 端点（首个预期用户：3D 网格等新
  文件型对象的下载端点，不再在服务端 per-type 抄下载接口）：
  ```python
  def register_routes(add_route):
      def download(oid: str):
          ...
      add_route("/ext/meshes/{oid}", download)            # 默认 GET
      add_route("/ext/meshes", upload, methods=("POST",))  # 多方法透传
  ```
  服务端 `RouteRegistrar` 强制三条（插件绕不过）：
  1. 路径必须 `/ext/` 前缀（与核心端点命名空间隔离，插件抢不了 `/health` 等系统端点）；
  2. **自动挂 auth 依赖**（与 `/jobs` 等同一道 token 闸门，插件想漏挂鉴权都做不到）；
  3. 插件加载半路失败 ⇒ 其已注册的路由整体回滚（与算子的注册表快照回滚对齐）。
  生命周期与算子一致：随插件文件落 `PLUGINS_DIR` 持久化、重启扫描重新注册；
  重传同文件「全摘旧路由、登全部新」；`DELETE /admin/plugins/<file>` 同时摘除其路由
  （响应带 `routes_removed`）；上传响应带 `routes` 字段。声明了 `register_routes` 但
  服务端版本过旧（无注册器）⇒ 加载明确报错，不静默跳过。
  约束路由仍是进程内全信任代码（与算子同级），`/admin/plugins` 的 token 闸门不变。
- **节点侧**：`main.py` 在 `call_op` 前调 `ensure_plugin(url, "op.name", tok=tok)`；
  `flowx.json` 的 `files` 加上 `server_op.py`。版本比对走内容 sha256，节点更新后自动重传覆盖
- **服务端**：插件落盘 `PLUGINS_DIR`（默认 `/models/plugins.d`，bind-mount 持久化），
  启动自动扫描；`POST /admin/plugins`（上传热加载）/ `GET /admin/plugins` / `DELETE`；
  `/ops` 中插件算子带 `plugin_hash` 字段
- **⚠️ 安全闸门**：`INFERENCE_TOKEN` 为空时 `/admin/*` 一律 404（上传接口=远程代码执行，
  公网隧道必须配 token）；配了 token 后流水线 `service_token` Param 必须填同一值，
  否则所有节点 401。参考实现：`nodes/detail-refine/`（server_op.py + ensure_plugin 调用）
- **⚠️ 重名冲突**：上传与既有算子跨文件重名（或遮蔽核心算子）默认 **409 + 注册表/文件
  全量回滚**；显式接管需 `force=true`（会 WARN 提示重启扫描顺序漂移风险）。注意重启后
  服务端按文件名字典序扫描，跨文件重名的归属可能漂移——接管后应 DELETE 旧插件文件消除歧义。
  算子已存在但非本节点上传时，`ensure_plugin` 视为可用直接复用（软注册），不要强行覆盖
- **⚠️ register 声明即契约**：`inputs`/`outputs` 没声明的参数/输出会被服务端**静默丢弃**
  （不报错！）——节点加了新参数但算子实际收到默认值，查半天发现是 inputs 没加。改完
  必须看服务端日志打印的实际收到值来验证。

## flowx.json 规范

- 必填：`name`（字母开头，snake_case/kebab-case）、`language`、`entry`（文件必须存在）、`parameters`（可为空数组）
- 每个参数的 `description` 必须详细说明所需数据（格式/单位/取值），这是 workflow 接线的依据；推荐加 `source: { nodeRef, output }` 标注推荐来源节点包
- **参数 type 只认 `string`/`integer`/`float`**（不认 `number`/`boolean`——布尔用 integer 0/1 或 string）
- **`main.py` 的 `param()` 默认值才是运行时生效值**：flowx.json 的 `default` 只做 UI 展示，
  画布不设参就不注入 env——两边默认值要保持一致，否则"画布显示的值"和"实际跑的值"不同
- 带 runtime asset（server_op.py）的节点 flowx.json 必须声明
  `executor: {supportedTypes:[local,docker], preferredType:local, bundled:true}`
- 执行器能力用 `executor.supportedTypes` + `executor.preferredType` 声明（不绑定用户实例名）；详见下文「执行器选择」
- 参数注入优先 `env`（`{"CITY": "{{ Param.city }}"}`），模板只允许 `{{ Param.* }}` 或字面量，禁止引用节点实例 ID
- 输出用 `extract: {"type": "codec-block"}`（代码打印 ```flowx-yaml 块）或 `regex`
- Mock 测试：`mock: {enabled: true, entry: "mock.py"}`，可用 `FLOWX_PARAM_*` 或裸大写参数名读参

## 执行器选择（节点包与流水线编排必读）

节点包会被不同用户/环境复用，**flowx.json 不绑定用户自建执行器实例名**。新节点包只声明支持的执行器类型与偏好：

```json
"executor": {
  "supportedTypes": ["local", "docker"],
  "preferredType": "local"
}
```

- `supportedTypes`：节点支持 `local`/`docker` 中的哪些类型；为空时走旧版兼容规则。
- `preferredType`：默认偏好的类型，必须包含在 `supportedTypes` 中；缺省时使用 `supportedTypes[0]`。
- 依赖宿主机 CLI/路径的节点写 `supportedTypes: ["local"]`；必须容器隔离/特定镜像的写 `["docker"]`；两者都能运行才写 `["local", "docker"]`。
- `image` 是 Docker 能力声明，不代表必须 Docker；是否用 Docker 由 `supportedTypes/preferredType` 或 workflow 选择决定。
- 旧字段 `executor.ref`/`executor.type` 仍兼容已有节点；新节点包不要写 `ref`（实例名属于用户环境），也不要用 `type` 替代 portable 声明。

运行时解析优先级：workflow 节点 `config.executor` 显式选择 → 旧版 `executor.ref` → 旧版 `executor.type` → `supportedTypes/preferredType`（偏好类型不可用时按 supportedTypes 顺序降级）→ 仅有 `image` 归 docker → 全局默认执行器。`node list --json` 的顶层 `executor` 字段透出节点包声明，编排前先查看。

## 自定义 UI 组件（可选，module 模式）

画布节点可内嵌节点包自带的前端组件。flowx.json 声明：

```json
"ui": { "entry": "ui/node-widget.js", "width": 300, "height": 230, "collapsed": false, "apiVersion": 1 }
```

- **节点 UI 一律在节点自己的 ui bundle 中实现，禁止改 flowx-studio 前端来实现节点级 UI**：参数控件、实时预览、进度条、结果展示等所有节点特有 UI 都属于节点包；GlowNode/WorkflowCanvas 等画布外壳只保留所有节点通用的基础元素（图标/名称/状态徽章/连接点/入参返回区）。Studio 侧的合法改动仅限通用数据管道（如把数据透传进 `props`）
- `entry`：包内预编译单文件 `.js` bundle（≤10MB），格式不限——ESM 默认导出 `mount`，或 IIFE 调用 `window.FlowXNodeWidget.define(mount)`
- 契约：`mount(el, props) => { update(props), unmount() }`；`props` 含 `status`/`inputs`/`outputs`/`execution`（流水线实时 metadata，无运行实例为 null）与 `params`（该节点实例当前的 `config.params` 绑定值，常量或 `{{ 上游.输出 }}` 模板原样下发）
- **widget-def.js 约定是 `const WIDGET_SPEC = {...}`，不是 defineNode()**——写错格式前端静默回退默认折叠矮框 UI。widget 产物一律用 `_tools/build-widget.py <节点目录>` 生成，**禁止直接拷贝其它节点的产物**（拷来的是对方 widget-def 的烘焙版）
- **widget 对比滑块（compareInput）只在执行/回放态显示**（`props.execution` 为空即隐藏）——编辑态画布永远看不到，验证要停留在执行态或打开执行回放
- **UI bundle 缓存破坏**：前端按 `?v={updatedAt}` 加载 bundle，`node import --overwrite` 后 updatedAt 变化即自动刷新，强刷非必需但 F5 刷新画布数据是必要的
- **实时预览（`props.preview`，可选）**：节点脚本执行中途把预览帧地址以 stdout 标记行 `FLOWX_PREVIEW {"url": "...", "progress": 0~1, "token": "..."}` 上报（媒体本体不走 stdout/base64）；Studio 拦截标记（不落日志）记录帧来源，广播轻量 `node_preview` SSE（只带进度），前端以 `<img>` 直读 `GET /api/v1/executions/:id/nodes/:nodeId/preview-frame`（Studio 向帧源中转拉取）。帧以 `props.preview.url` 透传给组件（节点完成后保留最后一帧——帧源与 Studio 来源映射均有 TTL，组件需处理 img onerror 回退；回放态缺省，必须判空）。参考实现：flowx-pixelforge `nodes/ksampler/ui/node-widget.js` 预览面板 + `flowx_client.py` 的 `emit_preview()` + `inference-server/app/preview.py` 帧缓冲。**结果图（无采样过程的算子）用 `flowx_client.emit_result_preview(base, oid, tok)` 上报 `{host}/images/{oid}` 即可，媒体不进 outputs/metadata**
- **参数来源标注（必做）**：渲染参数时不要直接展示 `{{ Param.xxx }}` 原始绑定串，优先用 `props.paramSources[key]` 渲染来源说明——`workflow` → `⚡ 流水线参数 · 参数名 = 当前值`（附 paramValue）；`node` → `🔗 上游节点显示名 · 字段`（执行中/回放时用 runtimeValue 补实时值）；`literal` → `✏️ 自定义值`。`paramSources` 缺省时（旧版 Studio）才回退展示原始绑定串。参考实现：flowx-txt2img 各节点 widget 的 `sourceCaptionOf`
- **参数调整控件**：组件渲染滑杆/下拉等控件后调用 `props.onParamsChange(params)` 把**完整参数表**写回该节点的 `config.params`（全量替换，传 `{}` 清空），Studio 自动写回 workflow YAML 并持久化；回放态（查看历史执行快照）下 `onParamsChange` 为 undefined，调用前必须判空进入只读模式
- **对比图控件三要素**：widget-def `compareInput:'image'` + main.py `run_op(..., input_media=("image",))` + flowx.json `ui.height/collapsed:false`，缺一个滑块都不出现
- 参考实现：免构建原生 JS 示例 `tests/e2e/testdata/ui-demo-node/ui/node-widget.js`；React+Vite 工程模板 `templates/node-widget/`
- 改组件后只需重新 `node import` 生效，无需重启 server；在「节点管理→测试」面板有 UI 预览（预览中 onParamsChange 写回 Mock 测试的输入参数表单）
- 安全：组件代码在 Studio 前端上下文执行，只导入可信来源

## 媒体传递纪律（硬性，节点包必读）

**禁止把媒体本体塞进控制通道**：节点的 `outputs` / `emit()` / 执行 metadata / 日志行
里**不得**出现图片、音频、视频等媒体本体（`data:image/...;base64,...`、裸 base64、
二进制 hex）。控制通道只传不透明引用（服务端对象 ID、本地路径），否则执行
metadata 落库、`execution get` 响应、SSE 事件会被媒体撑爆。

结果可视化按这三条路（都不经过 base64）：
1. **预览帧（首选）**：执行中/完成后用 `flowx_client.emit_preview(url, progress, tok,
   base, job_id)` 或 `emit_result_preview(base, oid, tok)` 上报 `FLOWX_PREVIEW` 标记 →
   Studio 记录帧来源并由 `GET /api/v1/executions/:id/nodes/:nodeId/preview-frame`
   **中转拉取**（媒体是 HTTP 二进制），widget 读 `props.preview.url` 渲染。URL 必须经
   `flowx_client.host_base()` 构造（Studio 宿主机可达 ≠ 容器内可达），并给节点声明
   `service_url_host` 参数
2. **画布取对象本体**：widget 用节点级通用代理拉取第三方服务资源——
   `POST/GET /api/v1/executions/:id/nodes/:nodeId/service-proxy?path=/images/{id}&method=GET`
   （base/token 由 Studio 按该节点执行记录解析，防 SSRF；path/method/body 由 widget 自持），
   即 `nodes/_common/widget-base.js` 的 `nodeProxyUrl()`
3. **本地文件**：宿主路径用 widget 的 `mediaUrl()`（load-image / save-* 类节点）

历史教训：`image_io.thumb_data_url()`（`thumb_b64` 输出）是已废弃的内嵌路线——曾把
~10KB base64 缩略图写进每次执行的 metadata（584/585 执行记录里可见
`MaskPaint.thumb_b64` 等键），DB/API/SSE 全链路随之膨胀。该函数与 widget 回退分支
已删除，**新增节点一律不得复活**（存量节点已改为 `emit_result_preview`）。

## 中断/终止纪律（节点包必读）

流水线「终止执行」/节点超时 → flowx 本地执行器先向节点进程发 **SIGTERM**，
宽限期（`interruptGrace`，默认 10s）内不退出才 SIGKILL。因此与第三方服务交互、
任务可取消的节点必须做到两点：
1. **进程侧自清**：收到 SIGTERM/SIGINT 时定向取消自己提交的后台任务。
   `flowx_client` 已内置：`submit_job()` 登记进行中任务，信号处理器逐个
   `POST /interrupt`（短超时，必须落在宽限期内）后以 128+signal 退出。
2. **上报任务标识**：`emit_preview(..., base=..., job_id=...)` 带上服务基地址与 job id，
   Studio 侧才能在进程被强杀时**兜底转发** `/interrupt`（`CancelExecution` 对所有
   运行中且建立过服务连接的节点统一执行，与具体流水线无关）。

只调用同步 `/op` 的节点无需自清（服务端同步执行不可取消）；`call_op` 超时后由
服务端自行收尾。

## 导入与验证

1. `node import --type folder --path <dir>`（校验失败按 stderr 修正重试）
2. `node mock --id <N>` 验证节点逻辑（有 mock 时）
3. 同名同版本节点已存在时：`node import ... --overwrite` 原地更新（保持节点 ID，按 `name@version` 精确引用的流水线不受影响）；同名不同版本直接 import 即可并存（裸名称引用的流水线会解析到最新版本——想稳定就在 YAML 里写 `nodeRef: <name>@<version>`；反之注意：**版本锁定的流水线不会自动获得新版本的代码与 UI**，升级节点后需把流水线中的 nodeRef 改为新版本）
4. 画布验证：workflow YAML 用 `config.nodeRef: <name>` 引用后运行，浏览器查看内嵌 UI

## 流水线编排逐步追加纪律（2026-12-03 用户确立）

大流程（如「小说→分镜→角色卡→场景图→视频→成片」）**不要一次把图铺满**：
1. 第一张图只放**当前阶段**的最小节点集（如「参考资产阶段」：主角三视图 + 场景图）
2. 跑完 status=success **自然停下** → 用户验收关键产物（形象/场景是否满意）
3. 用户说「继续」→ `execution yaml` 导出 + add-node 追加下一阶段节点 → continue
4. 每个停点验收一次；路线变更（换模型/换形象）时，未跑的节点全部重写而非沿用

好处：形象类产物需要人眼验收定版；路线变更时不浪费预编排的下游节点；
快照历史清晰记录每一步决策。
