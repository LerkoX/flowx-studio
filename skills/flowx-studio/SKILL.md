---
name: flowx-studio
description: 管理 FlowX Studio 流水线与节点。当用户要求创建/修改/运行工作流（workflow）、导入或创建节点、Mock 测试节点、查询执行实例的日志/节点返回数据/metadata、或续跑已结束的执行（追加节点）时使用。server 未运行时先执行 `flowx-studio server start` 启动（见「Server 生命周期」）。
---

# FlowX Studio

通过 `flowx-studio` CLI 与本地 server 交互（HTTP REST，默认 `http://127.0.0.1:8080`，可用 `--server` 或 `FLOWX_STUDIO_SERVER_URL` 覆盖）。

每个子命令支持：
- `--help`：查看完整用法与示例（L2 用法层）
- `--schema`：输出参数的 JSON Schema 后退出（L3 契约层，用于精确构造参数）
- `--json`：以 JSON 输出结果（查询类命令）

## Server 生命周期（先读这里）

调用任何 workflow/node 命令前，先确保 server 在运行：
1. `flowx-studio server status` → 输出 `stopped` 则执行第 2 步
2. `flowx-studio server start` → 后台启动并阻塞到就绪，输出 `Server started pid=N url=...`
3. 启动失败时查看 `~/.flowx-studio/server.log`

（`server stop` 用于显式停止；通常无需停止，server 单例常驻即可。）

## 命令速查

| 任务 | 命令 |
| --- | --- |
| 检查/启动/停止 server | `flowx-studio server status` / `server start` / `server stop` |
| 列出节点（查 nodeRef 名称） | `flowx-studio node list --json` |
| 创建节点 | `flowx-studio node create --file node.yaml` |
| 原地更新节点（YAML 定义，保持 ID） | `flowx-studio node update --id <N> --file node.yaml` |
| 导入节点包（flowx.json） | `flowx-studio node import --type git --url <repo>` 或 `--type folder --path <dir>`；同名同版本存在时加 `--overwrite` 原地更新；同名不同版本直接并存 |
| Mock 测试节点 | `flowx-studio node mock --id <N> [--params '{...}']` |
| 删除节点 | `flowx-studio node delete --id <N>` |
| 列出流水线 | `flowx-studio workflow list [--json]` |
| 创建流水线 | `flowx-studio workflow create --name <n> --file wf.yaml` |
| 更新流水线 | `flowx-studio workflow update --id <N> [--file wf.yaml] [--status active]` |
| 运行流水线 | `flowx-studio workflow run --id <N> [--follow]` |
| 删除流水线 | `flowx-studio workflow delete --id <N>` |
| 列出执行器实例（查 executor.ref 名称） | `flowx-studio executor list [--json]` |
| 创建执行器（docker 可多个，支持远程 host） | `flowx-studio executor create --file exec.yaml` |
| 设为全局默认执行器 | `flowx-studio executor set-default --id <N>` |
| 禁用/启用执行器（docker 实例；禁用后类型解析跳过、按名引用报错；默认执行器禁止禁用） | `flowx-studio executor disable --id <N>` / `executor enable --id <N>` |
| 测试 docker 执行器与 daemon 的连接状态（不创建容器；仅 docker 实例；失败退出码 1） | `flowx-studio executor test --id <N>` |
| 列出执行实例 | `flowx-studio execution list [--workflow <N>] [--status success] --json` |
| 查询执行详情（metadata/参数） | `flowx-studio execution get --id <E> --json` |
| 导出执行的快照 YAML（独立图定义） | `flowx-studio execution yaml --id <E> > snap.yaml` |
| 查询节点状态与返回数据 | `flowx-studio execution nodes --id <E> --json` |
| 查询节点日志 | `flowx-studio execution logs --id <E> [--node <节点ID>] [--level error] --json` |
| 续跑已结束的执行（可追加节点） | `flowx-studio execution continue --id <E> [--file wf.yaml] [--follow] [--no-run]` |
| 结构化读/改 YAML（局部操作，避免全文进出上下文） | `flowx-studio yaml graph/nodes/get <file>`；`yaml add-node/add-edge/remove-edge <file>` |
| 暂停运行中的执行（层边界生效） | `flowx-studio execution pause --id <E>` |
| 恢复已暂停的执行 | `flowx-studio execution resume --id <E> [--follow]` |

## 约定

- 认证：CLI 自动读取 `<data-dir>/auth.token`（或 `FLOWX_STUDIO_AUTH_TOKEN`），无需手动配置；401 时提示用户检查 token。
- 退出码：`0` 成功；`1` 业务/校验失败（stderr 含错误详情与重试指引，修正后重试同一命令）；`2` 用法错误。
- YAML 校验失败时按 stderr 的错误详情修正 YAML 后重试（错误文本即重试指令）。
- 生成 FlowX YAML 时优先用 `config.nodeRef` 引用 `node list` 查到的已有节点，不要内联节点代码。引用支持版本锁定：`name@version` 精确锁定（生产流水线推荐），裸 `name` 解析到该名称的最新版本（import 新版本后行为会漂移）。
- 节点间传参：flowx.json 模板只允许 `{{ Param.* }}`；上游节点数据在 workflow YAML 节点 `config.params` 中绑定（如 `weatherCity: "{{ GetWeather.city }}"`，实例 ID 用本 YAML `Nodes` 的键）。节点参数上的 `source` 字段标注了推荐来源节点包和输出字段，可依此接线；未绑定的参数回退到 workflow 级 `Param`。详见 `docs/11-node-package.md` 11.7 节。
- YAML 要求：`Name` 非空；`Nodes` 为非空 map；`Graph` 以 `stateDiagram-v2` 或 `flowchart <方向>`（如 `flowchart TD`，旧写法 `graph TD` 亦可）开头且至少一条迁移（两种图都沿用 `[*]` 起止节点写法）；内联节点声明的 `executor` 必须在 `Executors` 中定义，`nodeRef` 节点由展开器自动补充。
- **flowchart 支持 subgraph 分组**：`subgraph 组ID[显示名] ... end` 把一组节点包进视觉分组（可嵌套），执行语义与扁平边完全等价（解析时递归拍平），前端画布渲染为紫色虚线背景框。flowchart 条件边写法为 `A -->|{{ expr }}| B`（等价 stateDiagram 的 `A --> B: {{ expr }}`）；节点可带行内定义 `A[显示文本]`，不影响边解析。推荐写法：`KSampler[KSampler Inpaint] --> VAEDecode`（节点 ID 仍是 `KSampler`，`Nodes:` 键也必须仍是 `KSampler`）；禁止把显示文本裸写成 `KSampler Inpaint --> VAEDecode`（空格会被解析成新节点/非法 ID，导致边断开）。
- **节点 ID 仅支持 ASCII**（字母/数字/下划线/连字符）：`Nodes` 的键与 `Graph` 中的节点名禁止使用中文等非 ASCII 字符（底层 mermaid 解析器会静默丢弃含非 ASCII 标识符的边，导致接线断裂、节点变孤立起点）。显示名可用中文——通过节点的 `name` 字段设置（如 `name: 回声`），不影响图解析。
- **生图/视频等 GPU 流水线的 `inference-ensure` 节点必须填 `expect_resident`**（1.4.0 起为必填参数）：按流水线 loader 节点实际使用的模型填写常驻键清单（checkpoint 写裸名如 `ponyDiffusionV6XL_v6StartWithThisOne`；flux 组件带前缀 `flux-unet:<文件>,flux-clip:t5=<文件>,flux-vae:vae`；controlnet 写 `cn:<名>`）。它是清场保留清单（keep）与复用感知的依据——留空会把常驻模型全卸掉（同流水线连跑每次重载数分钟）。flux 系列 loader 的模型参数默认值即 flowx.json 的 default（如 `flux1-schnell-Q4_K_S.gguf`）。流水线末尾挂 `lease-release` 节点立即交还 FIFO 闸门。
- `workflow update` 省略的字段会保留原值（CLI 自动合并）。
- **改 workflow 前必须先拉最新配置做基座**：用户可能已在画布上改过节点参数（如 MaskPaint 换图/涂蒙版），在本地旧 yaml 快照上修改再整份 update 会静默冲掉用户改动（exec 1052 教训）。正确流程：`workflow list --json` 取目标流水线 `yamlConfig` 落盘 → 在这份最新 yaml 上修改 → `workflow update --file` 推回并抽查关键字段。画布侧参数丢失时可从 `execution yaml --id <N>` 的快照找回。
- **Graph 的 subgraph 标题禁止换行**：`subgraph ID[标题]` 必须单行写完，标题跨行（如 yaml 双引号串里的 `\n`）会打断 mermaid 解析——后续边静默丢失，节点变孤立根节点被调度器全部并行起跑，绑不定参数级联报错（exec 1041 教训）。
- **重绘蒙版边界铁律：要么整裹一个语义部位，要么不碰**——蒙版边界切在部位中间（如一条腿只圈上半段）会让模型脑补上半段、原图保留下半段，拼接处必拧。局部重绘前先想清楚目标区域是否自洽完整。
- **工作区 target_long_side 按原图定，不要盲目放大**：原图 800px 时 crop 放大到 1536 是“虚假分辨率”（超出原图的部分是算法放大，无信息增益），反而把采样耗时翻倍。SD1.5 局部重绘工作区取与原图同档或略低即可（如原图 800 → 1024，提速 4-5 倍且贴回无缩放损失）。
- **局部重绘提示词别写“场景化/带动作”的描述**（如某部位“放在某处”），容易让模型画出整体人或错乱结构；用纯部位词，或直接复用主管线的 EncodePos/EncodeNeg conditioning。
- `execution pause` / `execution resume`：暂停/恢复运行中的执行。层边界暂停——状态立即置为 `paused`，当前并发层节点执行完后挂起（不中断运行中的节点）。暂停时自动导出运行时快照，**server 重启后 resume 会从快照重建并增量续跑**（已终结节点跳过，崩溃时 RUNNING 的节点重跑）。`paused` 状态不可 `continue`
- `execution continue` 用于已结束（success/failed/cancelled）的执行实例：不带 `--file` 时增量重跑——**仅 `success` 节点跳过，`failed`/`cancelled`/未运行节点重置后真正重跑**（flowx v0.2.0 起；失败节点无有效输出，跳过等于空跑）；续跑前 CLI 打印续跑计划（**跳过/重跑/新增三类**——快照里有但尚无执行记录的节点算新增，不再误并入“重跑 0 个”）。带 `--file` 时更新该执行的**运行时快照**（追加节点，或改 failed/cancelled 节点的 env/params 后重跑——`success` 节点任何修改都会被拒绝）再继续运行。执行整体状态由节点终态聚合：有 failed/cancelled 节点则整体 `failed`（不再无条件 success）。续跑沿用同一执行 ID，日志与节点记录追加，可通过 `execution logs/nodes/get` 查询。
- **执行实例是独立于模板的个体**：续跑修改的是该执行的快照（DB `runtime_yaml`），不是流水线定义；前端回放态画布也按快照渲染。标准改法：`execution yaml --id <E> > snap.yaml` 导出快照 → 编辑（Graph 加边、Nodes 加节点）→ `execution continue --id <E> --file snap.yaml`。`--no-run` 仅更新快照不执行（后端校验并展开新节点后持久化），之后 `execution continue --id <E>`（不带 --file）按需执行新增节点。
- **长 YAML 用 `yaml` 子命令做局部读写**（纯本地文件操作）：快照物化节点的 steps 很占篇幅，不要整份读入上下文。`yaml nodes <f>`（节点概要：id/名称/nodeRef，无 steps）、`yaml graph <f>`（仅 mermaid 接线）、`yaml get <f> <节点ID>`（单节点子树）、`yaml add-node <f> --id N --ref echo@1.1.0 [--name 名称] [--executor local|docker|<实例ref>] [--param k=v]... [--after A]`（追加编写态节点；--executor 直接写入新节点 config.executor，免去 add-node 后再手工改 yaml；--after 自动把 A 的出边改经新节点，含 `[*]`）、`yaml add-edge/remove-edge <f> --from A --to B`（幂等加边/按对删边）。写操作整体重编码（键按字母序、丢注释），语义无影响。
- **快照编辑规则**：快照中已有的节点保持原样（物化形式，带 steps，展开器会跳过）；**新增节点直接写编写态**（`config.nodeRef` + `config.params`，可选 `config.executor`，无需节点级 `executor`/`steps`，展开器自动物化并复用快照中同类型的执行器条目）；`Version`/`Name` 不可变、**`Param` 允许更新**（换 service_url/token 后续跑剩余节点，不必整炉重跑）、`Executors` 已有条目不可修改但**允许新增**，且**无节点引用的条目允许删除**（节点重写为编写态后物化残留的 docker 条目不再堵死快照更新）；`success`/`running` 节点不可删改（env/params 任何差异都会报 `cannot modify node`），`failed`/`cancelled`/未运行节点可改配置后重跑。改失败节点参数推荐把该节点重写为**编写态**（nodeRef+params）让展开器重新物化。**纯删除节点（不在 AddNodes）的关联边随之消亡**，不会像替换节点那样被恢复——删一个仍被边引用的失败节点不再是死路。

## Workflow YAML 最小契约（无代码库时按此编写）

`workflow create --schema` 返回的是 CLI 入参 schema，不是 Workflow YAML schema。当前核心顶层字段为 `Version`、`Name`、`Metadate`（历史拼写）、`AI`、`Param`、`Executors`、`Logging`、`Graph`、`Nodes`、`MaxLoopIterations`；编排时通常只写 `Name`、`Param`（可选）、`Graph`、`Nodes`、`MaxLoopIterations`（仅回环图），其余高级字段没有用户明确要求或完整文档时不要生成。

### nodeRef 编写态模板（首选）

编排已有节点包时使用此形式；默认不写 `steps`、节点级 `executor`、`Executors`，需要覆盖执行器时仅写 `config.executor`（见下文）：

```yaml
Name: echo-chain
Graph: |
  stateDiagram-v2
    [*] --> FirstEcho
    FirstEcho --> SecondEcho
    SecondEcho --> [*]
Nodes:
  FirstEcho:
    name: 第一个回声
    config:
      nodeRef: echo@1.1.0
      params:
        message: "hello"          # 单节点使用的值直接写字面量，不要提升为 workflow Param
  SecondEcho:
    name: 第二个回声
    config:
      nodeRef: echo@1.1.0
      params:
        message: "{{ FirstEcho.text }}"
```

- `Name`/`Graph`/`Nodes` 必填；`Graph` 必须以 `stateDiagram-v2` 或 `flowchart <方向>` 开头且至少一条迁移。flowchart 可用 `subgraph` 做节点视觉分组（仅展示语义，画布渲染分组框）。
- `Nodes` 的键与 `Graph` 节点名必须是 ASCII；`name`/`description` 可写中文展示名。
- `config.nodeRef` 用 `node list --json` 查询到的 `name` 或 `name@version`；生产流水线优先精确版本。
- `config.params` 的值可为常量、`{{ UpstreamNode.output }}` 或 `{{ Param.key }}`；按节点 `parameters[].source` 推荐接线。未绑定的参数回退到同名 workflow 级 `Param`。

#### Workflow 级 `Param` 使用原则（重要）

**默认把值写死在节点自己的 `config.params` 里（字面量），不要放进 workflow 级 `Param`。** 只有同时满足以下条件的值才提升到 `Param`：

1. **被多个节点引用**（如所有节点都需要的 `service_url`/`service_token`、多个节点共用的 `project_dir`）；或
2. **公共配置类**——用户运行前需要统一调整的全局开关/地址/凭证。

仅被单个节点使用的参数（如某个采样节点的 `steps`/`cfg`、某个编码节点的 prompt）必须直接写为 `config.params` 字面量，不要用 `{{ Param.xxx }}` 绕一层——这只会让 YAML 更散、参数来源更难追踪。判断口诀：**"这个值改的时候是不是希望全流水线一起生效？" 是→`Param`；否→写死在节点里。**

审查/整改既有流水线时同样按此处理：统计每个 `Param` 键被 `Nodes` 引用的节点数，仅 1 个节点引用的内联回该节点并删除 `Param` 条目，无人引用的直接删除；`Param` 清空后移除整个 `Param:` 块。

- 纯 `nodeRef` 流水线通常省略顶层 `Executors` 和节点级 `executor`，运行时按节点包偏好自动选择。需要覆盖时在 `config.executor` 中写已选中的执行器（见下文），不要使用顶层 `Executors` 去覆盖节点包。
- `config.executor` 支持三种写法：`executor: local` / `executor: docker`（类型级选择）、`executor: docker-gpu`（具体实例简写）、`executor: {type: docker, ref: docker-gpu}`（推荐显式写法）。实例类型必须在节点包 `executor.supportedTypes` 中；同一次编排中所有选择 Docker 的节点通常复用同一个已选实例。
- 顶层 `Executors` 一旦存在，校验器会要求**内联节点**都有节点级 `executor` 字段；`nodeRef` 节点由展开器补充，因此混合流水线无需给 nodeRef 节点重复声明。nodeRef-only 模板不要添加空 `Executors`。

显式覆盖单个 nodeRef 节点时写：

```yaml
Nodes:
  Train:
    config:
      nodeRef: train@1.0.0
      executor:
        type: docker
        ref: docker-gpu
```

### 内联节点模板（仅用户明确要求或没有可复用节点包时）

```yaml
Name: inline-demo
Graph: |
  stateDiagram-v2
    [*] --> Echo
    Echo --> [*]
Nodes:
  Echo:
    name: 内联回声
    executor: local-shell
    steps:
      - name: run
        run: |
          printf '```flowx-yaml\n'
          printf 'text: "hello"\n'
          printf '```\n'
    extract:
      type: codec-block
Executors:
  local-shell:
    type: local
    config:
      shell: bash
```

- `Executors` 是 map：键为流水线内执行器名，字段为 `type`（当前用 `local`/`docker`）、可选 `description`、可选 `config`。
- 内联节点必须设置 `executor` 并引用 `Executors` 中已定义的键；`steps[].run` 是 shell 脚本；需要输出时显式设置 `extract.type: codec-block` 并打印 ```flowx-yaml 块。
- local 常用 `config`：`shell`、`workdir`、`timeout`、`env`、`pty`。
- docker 常用 `config`：`image`、`host`、`tlsVerify`、`certPath`、`registry`、`network`、`workdir`、`volumes`、`env`、`tty`。内联 docker 示例：

```yaml
Executors:
  python-docker:
    type: docker
    config:
      image: python:3.11-slim
      workdir: /app
```

- `id`、`runtime` 是快照/运行时字段，编写新流水线时不要手写；已物化的快照节点带 `steps`，按快照编辑规则处理。

## 节点编写指南（创建/修改节点包时必读）

### 设计前置：动手前必须与用户确认两件事

1. **是否带自定义 UI**（ui/ widget）：纯参数面板够用，还是需要画布内嵌组件？
   有实时数据（预览帧/进度）或结果可视化需求时推荐带；不带 UI 的节点至少把
   关键中间信息写进 outputs（节点返回区可见）。
2. **节点粒度**：单体节点（少接线、上手快）还是细分节点链（每步可观察、
   中间产物可复用/可替换，ComfyUI 风格）？默认建议：
   - 用户明确要操作空间/需要观察中间细节 → **细分**（参照 ComfyUI 对应节点拆分：
     加载→编码→latent→采样→解码分离，中间产物用对象引用接线）
   - 细分链稳定后，可再补一个聚合节点封装常用路径（两者并存，互不冲突）
   - 拿不准就直接问用户，不要擅自做粒度决策

节点包 = 一个目录：`flowx.json`（清单，必需）+ 入口代码 + 可选 `ui/`（自定义画布组件）。完整规范见仓库 `docs/11-node-package.md`，以下为速查：

### 自包含节点（服务端算子自注册，flowx-inference-server）

推理服务（flowx-pixelforge）支持**节点包自带服务端算子**：节点目录放一个
`server_op.py`，节点运行时经 `flowx_client.ensure_plugin()` 自动上传注册到推理服务，
服务端无需手动部署——加能力 = 只写一个节点包。

#### 算子来源分层与选型纪律（先判断该走哪层，再动手）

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

#### 实现契约

- **插件契约（算子）**：`server_op.py` 定义模块级 `register(registry)`，内部用
  `@registry.register("op.name", inputs={...}, outputs={...}, description=...)` 声明算子；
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

### flowx.json 规范

- 必填：`name`（字母开头，snake_case/kebab-case）、`language`、`entry`（文件必须存在）、`parameters`（可为空数组）
- 每个参数的 `description` 必须详细说明所需数据（格式/单位/取值），这是 workflow 接线的依据；推荐加 `source: { nodeRef, output }` 标注推荐来源节点包
- 执行器能力用 `executor.supportedTypes` + `executor.preferredType` 声明（不绑定用户实例名）；详见下文「执行器选择」
- 参数注入优先 `env`（`{"CITY": "{{ Param.city }}"}`），模板只允许 `{{ Param.* }}` 或字面量，禁止引用节点实例 ID
- 输出用 `extract: {"type": "codec-block"}`（代码打印 ```flowx-yaml 块）或 `regex`
- Mock 测试：`mock: {enabled: true, entry: "mock.py"}`，可用 `FLOWX_PARAM_*` 或裸大写参数名读参

### 执行器选择（节点包与流水线编排必读）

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

创建/更新 workflow 时的 AI 选择策略：

1. 先按各节点 `preferredType` 生成 YAML，**不逐节点询问**。
2. 只有用户明确要求指定/切换执行器，或偏好类型不可用且存在多个可降级类型时才询问；按“执行器类型”聚合询问，不按节点逐个询问。
3. 若选中 `docker` 且系统有多个 Docker 实例，再询问一次以选择具体实例；同一 workflow 中所有被选为 Docker 的节点默认复用该实例。
4. 对单个节点有特殊要求时，只覆盖该节点的 `config.executor`。

nodeRef 节点显式选择写法（推荐对象形式）：

```yaml
config:
  nodeRef: train@1.0.0
  executor:
    type: docker
    ref: docker-gpu
```

也支持简写 `executor: docker`（类型级）或 `executor: docker-gpu`（实例级）。选择必须被节点 `supportedTypes` 允许；未声明 `supportedTypes` 的旧节点不做限制。


### 自定义 UI 组件（可选，module 模式）

画布节点可内嵌节点包自带的前端组件。flowx.json 声明：

```json
"ui": { "entry": "ui/node-widget.js", "width": 300, "height": 230, "collapsed": false, "apiVersion": 1 }
```

- **节点 UI 一律在节点自己的 ui bundle 中实现，禁止改 flowx-studio 前端来实现节点级 UI**：参数控件、实时预览、进度条、结果展示等所有节点特有 UI 都属于节点包；GlowNode/WorkflowCanvas 等画布外壳只保留所有节点通用的基础元素（图标/名称/状态徽章/连接点/入参返回区）。Studio 侧的合法改动仅限通用数据管道（如把数据透传进 `props`）
- `entry`：包内预编译单文件 `.js` bundle（≤10MB），格式不限——ESM 默认导出 `mount`，或 IIFE 调用 `window.FlowXNodeWidget.define(mount)`
- 契约：`mount(el, props) => { update(props), unmount() }`；`props` 含 `status`/`inputs`/`outputs`/`execution`（流水线实时 metadata，无运行实例为 null）与 `params`（该节点实例当前的 `config.params` 绑定值，常量或 `{{ 上游.输出 }}` 模板原样下发）
- **实时预览（`props.preview`，可选）**：节点脚本执行中途把预览帧地址以 stdout 标记行 `FLOWX_PREVIEW {"url": "...", "progress": 0~1, "token": "..."}` 上报（媒体本体不走 stdout/base64）；Studio 拦截标记（不落日志）记录帧来源，广播轻量 `node_preview` SSE（只带进度），前端以 `<img>` 直读 `GET /api/v1/executions/:id/nodes/:nodeId/preview-frame`（Studio 向帧源中转拉取）。帧以 `props.preview.url` 透传给组件（节点完成后保留最后一帧——帧源与 Studio 来源映射均有 TTL，组件需处理 img onerror 回退；回放态缺省，必须判空）。参考实现：flowx-pixelforge `nodes/ksampler/ui/node-widget.js` 预览面板 + `flowx_client.py` 的 `emit_preview()` + `inference-server/app/preview.py` 帧缓冲。**结果图（无采样过程的算子）用 `flowx_client.emit_result_preview(base, oid, tok)` 上报 `{host}/images/{oid}` 即可，媒体不进 outputs/metadata**
- **参数来源标注（必做）**：渲染参数时不要直接展示 `{{ Param.xxx }}` 原始绑定串，优先用 `props.paramSources[key]` 渲染来源说明——`workflow` → `⚡ 流水线参数 · 参数名 = 当前值`（附 paramValue）；`node` → `🔗 上游节点显示名 · 字段`（执行中/回放时用 runtimeValue 补实时值）；`literal` → `✏️ 自定义值`。`paramSources` 缺省时（旧版 Studio）才回退展示原始绑定串。参考实现：flowx-txt2img 各节点 widget 的 `sourceCaptionOf`
- **参数调整控件**：组件渲染滑杆/下拉等控件后调用 `props.onParamsChange(params)` 把**完整参数表**写回该节点的 `config.params`（全量替换，传 `{}` 清空），Studio 自动写回 workflow YAML 并持久化；回放态（查看历史执行快照）下 `onParamsChange` 为 undefined，调用前必须判空进入只读模式
- 参考实现：免构建原生 JS 示例 `tests/e2e/testdata/ui-demo-node/ui/node-widget.js`；React+Vite 工程模板 `templates/node-widget/`
- 改组件后只需重新 `node import` 生效，无需重启 server；在「节点管理→测试」面板有 UI 预览（预览中 onParamsChange 写回 Mock 测试的输入参数表单）
- 安全：组件代码在 Studio 前端上下文执行，只导入可信来源

### 媒体传递纪律（硬性，节点包必读）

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

### 中断/终止纪律（节点包必读）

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

### 导入与验证

1. `node import --type folder --path <dir>`（校验失败按 stderr 修正重试）
2. `node mock --id <N>` 验证节点逻辑（有 mock 时）
3. 同名同版本节点已存在时：`node import ... --overwrite` 原地更新（保持节点 ID，按 `name@version` 精确引用的流水线不受影响）；同名不同版本直接 import 即可并存（裸名称引用的流水线会解析到最新版本——想稳定就在 YAML 里写 `nodeRef: <name>@<version>`；反之注意：**版本锁定的流水线不会自动获得新版本的代码与 UI**，升级节点后需把流水线中的 nodeRef 改为新版本）
4. 画布验证：workflow YAML 用 `config.nodeRef: <name>` 引用后运行，浏览器查看内嵌 UI

## 验收物料展示页（本机 8899，产物统一放这里）

跑通的产出物（视频/图片/对比图）**统一放到 `~/flowx-view/`，并更新同目录 `index.html`**，
浏览器打开 <http://127.0.0.1:8899/> 即可看（`<video controls>` 内联播放）。

- 服务：`python3 -m http.server 8899 --bind 127.0.0.1 --directory ~/flowx-view`（常驻；
  新增文件无需重启，但 `index.html` 要手动改）
- 命名：`<编号>_<主题>_<类型>.<ext>`，**按批次占百位段**（`10_` 上色 / `20_` 电商 /
  `30_`~`41_` 去白边·分割·超分 / `50_` 抠图 / `60_` IC-Light / `70_` InstantID /
  `80_`~`90_` G11 批量·换装 / `100_` 投影 / **`110_`~ P2 视频** / 后续顺延勿复用）
- `index.html` 两处都改：顶部 `<ul>` 加一行链接（新批次带 🆕）+ 正文末尾加 `<h3>` 节
  （大图先缩到宽 ≤1600 再存，手机看不出来但体积小十倍）；详见 `~/flowx-view/README.md`
- 来源：`~/flowx-output/`（save-video/save-image 落盘）、`~/flowx-e2e-out/`（验收脚本产物）、
  从服务端下载的对象（`GET /videos/{id}` / `/images/{id}`）。
  ⚠️ 服务端 VIDEO/IMAGE 对象 TTL 默认 1 小时，**跑完立刻下载留档**，不要只留对象 ID

## 典型流程

0. `server status` 确认 server 运行中；若 `stopped` 则 `server start`
1. `node list --json` 查询可用节点 → 按「Workflow YAML 最小契约」生成 YAML 写入临时文件
2. `workflow create --name ... --file wf.yaml`（失败则按 stderr 修正重试）
3. 需要新节点时：编写 `flowx.json` + 代码 → `node import --type folder --path <dir>` → 回到第 2 步
4. 需要用户决策时：直接在对话中向用户提问
5. `workflow run --id <N> --follow` 执行并跟随日志
6. 执行后排查/取数：`execution get`（metadata）、`execution nodes`（节点返回）、`execution logs`（节点日志）
7. 需要在已结束的执行上追加节点继续跑：`execution yaml --id <E> > snap.yaml` 导出快照 → 编辑（新节点写编写态即可）→ `execution continue --id <E> --file snap.yaml --follow`
8. 在对话中向用户汇报执行结果
