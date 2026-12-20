---
name: flowx-studio
description: 使用 FlowX Studio 编排与运行流水线。当用户要求创建/修改/运行工作流（workflow）、导入节点、查询执行实例的日志/节点返回数据/metadata、续跑已结束的执行（追加节点或从指定节点重跑）、或管理推理侧存档（checkpoint）时使用；在 Windows 本机上编排推理流水线时同样使用（节点包已支持：local 执行器用 pwsh 物化，见「Windows 本地执行器」）。server 未运行时先执行 `flowx-studio server start` 启动（见「Server 生命周期」）。开发新节点包请用 flowx-node-dev skill。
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
| **钉住执行画布**（后续省略 `--id` 默认作用于该执行快照） | `flowx-studio execution pin --id <E>` / `execution unpin` / `execution current [--json]` |
| 查询执行详情（metadata/参数） | `flowx-studio execution get [--id <E>] --json`（pinned 时可省 --id，下同） |
| 导出执行的快照 YAML（独立图定义） | `flowx-studio execution yaml [--id <E>] > snap.yaml` |
| 查询节点状态与返回数据 | `flowx-studio execution nodes [--id <E>] --json` |
| 查询节点日志 | `flowx-studio execution logs [--id <E>] [--node <节点ID>] [--level error] --json` |
| **实时监控执行（SSE，失败秒报）** | `flowx-studio execution watch [--id <E>] [--follow-logs] [--json] [--timeout 30m] [--stall-timeout 8m]` |
| 续跑已结束的执行（可追加节点） | `flowx-studio execution continue [--id <E>] [--file wf.yaml] [--follow] [--no-run]` |
| 从指定节点重置重跑（上游 SUCCESS 输出复用） | `flowx-studio execution continue [--id <E>] --from <节点ID> [--file 改配置] [--no-run 仅重置]` |
| **钉住快照追加节点**（结构化改写快照，默认仅写不跑） | `flowx-studio execution add-node --node <ID> --ref <nodeRef> [--name ..] [--executor local] [--param k=v]... [--after A] [--edge-from X]... [--edge-to Y]... [--run]` |
| **钉住快照改参数**（仅非 SUCCESS/RUNNING 节点） | `flowx-studio execution set-param --node <ID> --param k=v ... [--run]` |
| **钉住快照接线**（上游输出绑定 + 自动加图边） | `flowx-studio execution connect --from <Node.field> --to <Node.param> [--run]` |
| **对象存活检查**（metadata 里对象 ID 探活） | `flowx-studio execution doctor [--id <E>] [--service-url ..] [--service-token ..]` |
| 结构化读/改 YAML（局部操作，避免全文进出上下文） | `flowx-studio yaml graph/nodes/get <file>`；`yaml add-node/add-edge/remove-edge <file>` |
| 暂停运行中的执行（层边界生效） | `flowx-studio execution pause --id <E>` |
| 恢复已暂停的执行 | `flowx-studio execution resume --id <E> [--follow]` |
| 推理侧存档列表/删除（⚠️ 存档在推理服务不在 Studio） | `flowx-studio checkpoint list/delete --url <推理服务地址> --token <token>`（或 env `FLOWX_INFER_URL`/`FLOWX_INFER_TOKEN`） |

## 约定

- 认证：CLI 自动读取 `<data-dir>/auth.token`（或 `FLOWX_STUDIO_AUTH_TOKEN`），无需手动配置；401 时提示用户检查 token。
- 退出码：`0` 成功；`1` 业务/校验失败（stderr 含错误详情与重试指引，修正后重试同一命令）；`2` 用法错误。
- YAML 校验失败时按 stderr 的错误详情修正 YAML 后重试（错误文本即重试指令）。
- 生成 FlowX YAML 时优先用 `config.nodeRef` 引用 `node list` 查到的已有节点，不要内联节点代码。引用支持版本锁定：`name@version` 精确锁定（生产流水线推荐），裸 `name` 解析到该名称的最新版本（import 新版本后行为会漂移）。
- 节点间传参：flowx.json 模板只允许 `{{ Param.* }}`；上游节点数据在 workflow YAML 节点 `config.params` 中绑定（如 `weatherCity: "{{ GetWeather.city }}"`，实例 ID 用本 YAML `Nodes` 的键）。节点参数上的 `source` 字段标注了推荐来源节点包和输出字段，可依此接线；未绑定的参数回退到 workflow 级 `Param`。详见 `docs/11-node-package.md` 11.7 节。
- YAML 要求：`Name` 非空；`Nodes` 为非空 map；`Graph` 以 `stateDiagram-v2` 或 `flowchart <方向>`（如 `flowchart TD`，旧写法 `graph TD` 亦可）开头且至少一条迁移（两种图都沿用 `[*]` 起止节点写法）；内联节点声明的 `executor` 必须在 `Executors` 中定义，`nodeRef` 节点由展开器自动补充。
- **flowchart 支持 subgraph 分组**：`subgraph 组ID[显示名] ... end` 把一组节点包进视觉分组（可嵌套），执行语义与扁平边完全等价（解析时递归拍平），前端画布渲染为紫色虚线背景框。flowchart 条件边写法为 `A -->|{{ expr }}| B`（等价 stateDiagram 的 `A --> B: {{ expr }}`）；节点可带行内定义 `A[显示文本]`，不影响边解析。推荐写法：`KSampler[KSampler Inpaint] --> VAEDecode`（节点 ID 仍是 `KSampler`，`Nodes:` 键也必须仍是 `KSampler`）；禁止把显示文本裸写成 `KSampler Inpaint --> VAEDecode`（空格会被解析成新节点/非法 ID，导致边断开）。**手工拼 mermaid 必须数 subgraph/end 配对**——漏写 `end` 会让前端解析失败画布全空白。
- **节点 ID 仅支持 ASCII**（字母/数字/下划线/连字符）：`Nodes` 的键与 `Graph` 中的节点名禁止使用中文等非 ASCII 字符（底层 mermaid 解析器会静默丢弃含非 ASCII 标识符的边，导致接线断裂、节点变孤立起点）。显示名可用中文——通过节点的 `name` 字段设置（如 `name: 回声`），不影响图解析。
- **节点 `name` = 画布标题**：画布显示的节点名优先取 `Nodes.<id>.name`，未写时回退节点包 `displayName`（多个同包节点会全长一个样，大图必须自己写标题）。展开器已改为**显式 name 优先**（2026-12-01 起；此前被 displayName 覆盖，`yaml add-node --name` 白写）。已执行实例也能改标题：`execution yaml --id <E> > snap.yaml` → 改 `Nodes.<id>.name` → `execution continue --id <E> --file snap.yaml --no-run`（Name 是纯展示字段，**不触发重跑**、不算 `cannot modify node`）。
- **生图/视频等 GPU 流水线的 `inference-ensure` 节点必须填 `expect_resident`**（1.4.0 起为必填参数）：按流水线 loader 节点实际使用的模型填写常驻键清单（checkpoint 写裸名如 `ponyDiffusionV6XL_v6StartWithThisOne`；flux 组件带前缀 `flux-unet:<文件>,flux-clip:t5=<文件>,flux-vae:vae`；controlnet 写 `cn:<名>`）。它是清场保留清单（keep）与复用感知的依据——留空会把常驻模型全卸掉（同流水线连跑每次重载数分钟）。flux 系列 loader 的模型参数默认值即 flowx.json 的 default（如 `flux1-schnell-Q4_K_S.gguf`）。流水线末尾挂 `lease-release` 节点立即交还 FIFO 闸门。
- `workflow update` 省略的字段会保留原值（CLI 自动合并）。
### 对象过期精准重置（批量 `--from` 多值）

服务端对象是内存态（重启即 404），对象过期时**精准重置失效对象所在链的最小上游集合**，不要 `--from` 粗暴全链路重置：

| 失效对象 | 最小上游集合 | `--from` 用法 |
|---|---|---|
| Qwen Pipe | TrLoad,TeLoad,VaeLoad | `--from TrLoad,TeLoad,VaeLoad` |
| H3 Pipe | H3TrLoad,H3TeLoad,H3VaeLoad | `--from H3TrLoad,H3TeLoad,H3VaeLoad` |
| 单角色卡（上游 Pipe 也过期） | GenCard + TrLoad,TeLoad,VaeLoad | `--from TrLoad,TeLoad,VaeLoad`（GenCard 在下游自动重置） |

**批量重置语义**：`--from A,B,C` 对每个节点独立 DFS 收集「该节点+后续」，**并集去重**——交叉下游（如 TrLoad+TeLoad 都指向 Pipe）只重置一次。重置后 `continue` 重跑重置集，上游 SUCCESS 保留。

**⚠️ 反例（不要这么做）**：`--from VramPolicy` 会重置 VramPolicy 的**全部下游**（含角色卡/法宝卡/场景卡），即使它们的 prompt 没变也会重跑浪费 ~5 分钟。要精准到失效对象所在链的最小上游。

**e2e 验证**（exec 2230/2231）：`--from TrLoad,TeLoad,VaeLoad` 批量重置 → Pipe/GenCard/GenScene/SaveCard/SaveScene 重置（并集去重，Pipe 只重置一次），H3 链不受影响；`--from TrLoad,GenCard` 交叉下游 → GenCard 只重置一次。

### 修改-续跑能力边界（2026-12-04 用户确认三项）

| 场景 | 支持度 | 机制/备注 |
|---|---|---|
| **从快照删除已物化节点** | ✅ **已修复** | 引擎在 `updateExecutionGraph` 持久化新快照后自动清理 `execution_nodes` 里快照已删的残留记录（`pruneRemovedNodeRecords`）。删节点后 continue 不再被「记录有但快照无」的 failed 残留阻塞（2228 事故根因已除）。 |
| **改 success 节点参数** | ✅ 间接支持（两步走） | `isNodeExecuted` 判定仅 SUCCESS/RUNNING 不可改。`--from 某success节点 --no-run` 重置为 PENDING → 之后 `continue --from 同节点 --file 改后yaml` 即可改参重跑。不是一步到位，但机制无 bug。 |
| **运行中改图** | ❌ **不支持（设计边界）** | 运行中实例有独立运行时状态（执行队列/并发层/租约），运行时改图引入一致性地狱。现有 `pause → 快照 → resume` 路径是安全边界，不做运行时改图。 |

- **同一工作流内多角色/多产物必须用独立节点链**：每类产物各自使用独立命名的生成+保存节点（如 `GenCardHanli→SaveImageHanli`、`GenCardMaliang→SaveImageMaliang`），组件装配节点（loader/pipe）共用；**禁止复用同一个生成节点改 prompt 重跑别的角色**——那会覆盖该节点的执行记录与产物语义（历史产物从执行记录里消失，2026-12-04 韩立/马良卡混用教训）。追加新产物时用 `execution continue --file`（或 `workflow update --file`）**新增**节点，历史产物链全部保留，可追溯、可按 `--from` 单独重跑。显示名（`name`）是纯展示字段，success 节点也能改名（如复用节点后把 `GenCard` 改名为 `文生图·马良卡` 对齐语义，不触发重跑）。
- **改 workflow 前必须先拉最新配置做基座**：用户可能已在画布上改过节点参数（如 MaskPaint 换图/涂蒙版），在本地旧 yaml 快照上修改再整份 update 会静默冲掉用户改动（exec 1052 教训）。正确流程：`workflow list --json` 取目标流水线 `yamlConfig` 落盘 → 在这份最新 yaml 上修改 → `workflow update --file` 推回并抽查关键字段。画布侧参数丢失时可从 `execution yaml --id <N>` 的快照找回。
- **Graph 的 subgraph 标题禁止换行**：`subgraph ID[标题]` 必须单行写完，标题跨行（如 yaml 双引号串里的 `\n`）会打断 mermaid 解析——后续边静默丢失，节点变孤立根节点被调度器全部并行起跑，绑不定参数级联报错（exec 1041 教训）。
- **重绘蒙版边界铁律：要么整裹一个语义部位，要么不碰**——蒙版边界切在部位中间（如一条腿只圈上半段）会让模型脑补上半段、原图保留下半段，拼接处必拧。局部重绘前先想清楚目标区域是否自洽完整。
- **工作区 target_long_side 按原图定，不要盲目放大**：原图 800px 时 crop 放大到 1536 是"虚假分辨率"（超出原图的部分是算法放大，无信息增益），反而把采样耗时翻倍。SD1.5 局部重绘工作区取与原图同档或略低即可（如原图 800 → 1024，提速 4-5 倍且贴回无缩放损失）。
- **局部重绘提示词别写"场景化/带动作"的描述**（如某部位"放在某处"），容易让模型画出整体人或错乱结构；用纯部位词，或直接复用主管线的 EncodePos/EncodeNeg conditioning。
- `execution pause` / `execution resume`：暂停/恢复运行中的执行。层边界暂停——状态立即置为 `paused`，当前并发层节点执行完后挂起（不中断运行中的节点）。暂停时自动导出运行时快照，**server 重启后 resume 会从快照重建并增量续跑**（已终结节点跳过，崩溃时 RUNNING 的节点重跑）。`paused` 状态不可 `continue`
- `execution continue` 用于已结束（success/failed/cancelled）的执行实例：不带 `--file` 时增量重跑——**仅 `success` 节点跳过，`failed`/`cancelled`/未运行节点重置后真正重跑**（flowx v0.2.0 起；失败节点无有效输出，跳过等于空跑）；续跑前 CLI 打印续跑计划（**跳过/重跑/新增三类**——快照里有但尚无执行记录的节点算新增，不再误并入"重跑 0 个"）。带 `--file` 时更新该执行的**运行时快照**（追加节点，或改 failed/cancelled 节点的 env/params 后重跑——`success` 节点任何修改都会被拒绝）再继续运行。执行整体状态由节点终态聚合：有 failed/cancelled 节点则整体 `failed`（不再无条件 success）。续跑沿用同一执行 ID，日志与节点记录追加，可通过 `execution logs/nodes/get` 查询。
- **`execution continue --from <节点ID>`（ResetFromNode）**：把指定节点及其全部下游（沿正向边 BFS，排除循环回边）重置为未执行态后重跑，上游 SUCCESS 节点输出直接复用不重跑。`--no-run` 仅重置不执行；`--file` 可同时改被重置节点的配置。典型用途：① 从中途某个节点换参数重跑（不用整炉重跑）；② 服务端重启后对象 id 失效时，重置「能重吐对象的节点」重建下游输入。注意：`--from` 用的是**执行快照**，不带 `--file` 不会吃 `workflow update` 的改动。
- **执行实例是独立于模板的个体**：续跑修改的是该执行的快照（DB `runtime_yaml`），不是流水线定义；前端回放态画布也按快照渲染。标准改法：`execution yaml --id <E> > snap.yaml` 导出快照 → 编辑（Graph 加边、Nodes 加节点）→ `execution continue --id <E> --file snap.yaml`。`--no-run` 仅更新快照不执行（后端校验并展开新节点后持久化），之后 `execution continue --id <E>`（不带 --file）按需执行新增节点。
- **长 YAML 用 `yaml` 子命令做局部读写**（纯本地文件操作）：快照物化节点的 steps 很占篇幅，不要整份读入上下文。`yaml nodes <f>`（节点概要：id/名称/nodeRef，无 steps）、`yaml graph <f>`（仅 mermaid 接线）、`yaml get <f> <节点ID>`（单节点子树）、`yaml add-node <f> --id N --ref echo@1.1.0 [--name 名称] [--executor local|docker|<实例ref>] [--param k=v]... [--after A]`（追加编写态节点；--executor 直接写入新节点 config.executor，免去 add-node 后再手工改 yaml；--after 自动把 A 的出边改经新节点，含 `[*]`）、`yaml add-edge/remove-edge <f> --from A --to B`（幂等加边/按对删边）。写操作整体重编码（键按字母序、丢注释），语义无影响。
- **快照编辑规则**：快照中已有的节点保持原样（物化形式，带 steps，展开器会跳过）；**新增节点直接写编写态**（`config.nodeRef` + `config.params`，可选 `config.executor`，无需节点级 `executor`/`steps`，展开器自动物化并复用快照中同类型的执行器条目）；`Version`/`Name` 不可变、**`Param` 允许更新**（换 service_url/token 后续跑剩余节点，不必整炉重跑）、`Executors` 已有条目不可修改但**允许新增**，且**无节点引用的条目允许删除**（节点重写为编写态后物化残留的 docker 条目不再堵死快照更新）；`success`/`running` 节点不可删改（env/params 任何差异都会报 `cannot modify node`），`failed`/`cancelled`/未运行节点可改配置后重跑。改失败节点参数推荐把该节点重写为**编写态**（nodeRef+params）让展开器重新物化。**纯删除节点（不在 AddNodes）的关联边随之消亡**，不会像替换节点那样被恢复——删一个仍被边引用的失败节点不再是死路。

## 排障速查（实战经验）

- **补救最小化原则（用户明确要求）**：修复失败时尽量不影响已生成（SUCCESS）的步骤——**禁止为了修一个失败节点去重置/重跑它的上游成功节点**。典型场景：下游节点报对象 `not found / 从未创建过`（服务端对象被 LRU 逐出/过期），**正解 = 新增一套 loader 节点（如 QwenTrLoad2/TeLoad2/VaeLoad2/Pipe2）+ 把失败节点的输入改接新 loader 的输出**，旧装配节点保持 SUCCESS 一字不动（2026-12-05 exec 2237 实战：H3 LRU 逐出 Qwen 对象后 GenS01Scene 404，新增 4 装配节点改接即跑通，全程未动任何已生成步骤）。
- **画布钉住规则（用户口令触发，最高优先；程序化模式已内置）**：用户说「钉住 / 钉住画布 / 钉住 <E> / 在这个画布上继续」时，**钉住的是执行实例 <E> 的画布快照，不是 workflow 列表置顶，也不是新建/修改 workflow**。标准流程：
  1. `flowx-studio execution pin --id <E>`（状态落 `<data-dir>/pinned_execution.json`；`execution current` 查看/刷新状态；`execution unpin` 解除）。之后 `get/yaml/nodes/logs/watch/continue/add-node/set-param/connect/doctor` 省略 `--id` 默认作用于该执行快照（也可显式 `--id` 临时覆盖）。
  2. 需要加分支/改参数时用结构化命令（内部自动现拉最新快照 → 改 YAML → `POST /executions/:id/continue {"run":false}` 写回快照，**不改 workflow 定义**）：
     - `execution add-node --node TelaLoad --ref tela-load@1.0.0 --param checkpoint=... --edge-from TelaLora`（新节点默认 `executor: local`；支持 `--after` 终态边改挂、`--edge-from/--edge-to` 多边）
     - `execution set-param --node TelaGen --param frames=243`（`SUCCESS`/`RUNNING` 节点拒绝修改，需先 `continue --from <节点> --no-run` 重置）
     - `execution connect --from LoadChar.image --to TelaGen.image`（设置 `{{ LoadChar.image }}` 绑定并幂等加图边）
     - 三个命令默认只写快照不执行；确认无误后 `execution continue --id <E>`（或加 `--run` 一步执行），再用 `execution watch` 盯。
  3. 编辑前先 `execution doctor [--id <E>]`：检查执行状态、快照是否存在、metadata 里的 image/video/audio 对象 ID 是否仍被推理服务持有（404=已过期）。过期对象不要动旧 SUCCESS 节点：用 `add-node` 新增 `load-image`/`load-video`（或 checkpoint-restore）重传已落盘产物，`connect` 重绑下游失败节点后再 `continue`（服务端对象缓存默认开，但跨服务/清缓存仍可能丢）。
  4. **禁止**：`workflow create`（不新建工作流）、`workflow update --file`（不写图纸定义）、`workflow run`（不新建执行）。运行一律 `execution continue --id <E>`；旧 SUCCESS 节点一字不动；新节点直接写编写态（`config.nodeRef` + `config.params` + `config.executor`），展开器自动物化。
  5. 用户说「解除钉住」或改钉别的执行（重新 `execution pin --id <E2>`）后按新目标执行。
  典型示例（钉住 2480 继续创作）：`execution pin --id 2480` → `execution doctor` → 新增角色/背景 LoadImage 节点 + tela 链（`add-node`/`connect`）→ `execution continue` → `execution watch`。全程不碰 workflow。
- **`workflow run` 不支持参数覆盖**：改参数要 `workflow update --file` 后重跑，不要找 run 的传参入口。
- **流水线模板不支持字符串内嵌变量**（只有整值替换）——`"prefix-{{ Param.x }}-suffix"` 不生效，需要拼接就在节点侧做。
- **`node list` 默认分页 20 条/页**：校验 nodeRef 是否齐全时要翻页或用 API `page_size=50`，漏看会误判节点不存在。
- **节点升版本号后必须同步所有引用它的流水线 yaml 的 nodeRef**：`nodeRef: name@旧版本` 仍解析到旧包，ensure_plugin 会拿旧包里的旧 `server_op.py` 把旧插件重新上传。版本不变只改内容（import --overwrite）则无此问题。
- **curl 手动 200 但节点 401 交替出现 → 先比 token 长度**：把节点实际发出的 Authorization 头长度与正确 token 比对（可用本地 HTTP header 代理抓），手滑少几个字符的 token 症状与"网络抖动"一模一样。
- **`load-image` 节点参数名是 `image_path`**（不是 `image`），引用其输出是 `image`；`load-video`/`load-image` 读的是**节点执行机本地路径**，不是服务端路径。
- **`save-video` 的 video 是参数不是图边**：在 yaml 里写 `config.params.video: "{{ 上游.video }}"`，不要试图在 Graph 里接线。
- **服务端对象是内存态**（重启即 404）：跨重启续跑用 `--from` 重置 loader 类节点重建，或把已落盘产物 `POST /images` 重传成新对象再改引用；长期方案是推理侧 `OBJECT_DISK_CACHE=1` 磁盘缓存 + checkpoint 存档节点（`checkpoint-save`/`checkpoint-restore`）。
- **Windows 上节点包报 `'FLOWX_WORK_DIR' 不是内部或外部命令`**：该执行器没配 `shell: pwsh`（落到了 `cmd /C`）。把 local 执行器的 shell 配成 `pwsh` 即可；见「Windows 本地执行器」。
- **内联节点报 `{{ 上游.字段 }} 无法解析`**：图里缺入边。引用上游输出的节点必须在图上位于其上游，否则两者并行起跑、拿不到值。
- **推理侧报 `unknown op 'sd.xxx'`**：算子名要带 `@版本戳`；先 `GET /ops` 拿注册表按基名解析，别写死版本。
- **节点日志中文全是乱码**：studio.db 的 `execution_logs.message` 里可能是 GBK 字节，用 `cast(message as blob)` 读出再按 gbk 解码。

## 监控纪律（2026-12-08 复盘后必读）

**一律用 `execution watch` 盯长任务**，不要自己写 `sleep + nodes` 轮询：

```bash
flowx-studio execution watch --id 2237 --stall-timeout 8m --timeout 30m
```

退出码：`0` 成功 · `2` 失败（打印失败节点名+原因首行）· `3` 超时 · `4` 卡死 · `5` 结束但仍有 pending 节点。

为什么必须用它（血泪复盘）：

1. **引擎 fail-fast**：任一节点失败 → `workflow-finish` → 整轮结束，其余节点永远 `pending`。
   轮询 `nodes` 看到 "pending" 会误判成"还在排队"，空等十几分钟。watch 直接收
   `node_complete(status=failed, error=...)` 与 `execution.completed`，当帧报警。
2. **失败的往往是你没盯的那个节点**：本次真凶是遗留的失败节点 `H3Pipe6`，
   我盯的 `S06*` 一直 pending。watch 统计**全图**节点，不看"我关心的那几个"。
3. **`status=success` ≠ 跑完了**：执行可能带着 N 个 `pending` 节点被判成功（fail-fast/本次续跑未包含）。
   watch 会显式点名这些节点（退出码 5）。
4. **MODEL 类对象 30 分钟孤儿到期**：`H3Pipe*/QwenPipe*` 等装配产物不落盘，
   超时回收后 encode/sample 秒失败（错误文本会写"对象已过期淘汰…补救：continue --from <loader>"）。
   → 装配与采样要在同一轮内完成；跨轮必须**重建整套装配**（loader 兄弟节点不会被 `--from` 级联重置，
   保险做法是新建一套 `H3TrLoad7/TeLoad7/VaeLoad7/Pipe7` 全新建节点）。
5. **`continue --file` 必须用现拉的最新快照**：拿旧 yaml 提交会因"缺少后来新增的 SUCCESS 节点"被拒
   （`cannot remove node "X" (status: SUCCESS)`）。
6. **失败后不要空转**：`execution list` 看执行级状态 + `~/.flowx-studio/server.log` 里
   `workflow-finish` / `workflow-node-failed` 两行，能立刻区分"还在跑"和"已结束"。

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

## Windows 本地执行器（节点包已支持；2026-12-20 起）

**结论先行**：Windows 上用 `local` 执行器跑**节点包（nodeRef）现在可以了**——
Studio 会按执行器的 shell 生成对应方言的物化脚本（`shell: pwsh` → PowerShell 方言）。
若报 `'FLOWX_WORK_DIR' 不是内部或外部命令`，说明该执行器**没配 pwsh**（落到了 `cmd /C`）。

| 环节 | 代码位置 | 行为 |
| --- | --- | --- |
| 节点物化 | `internal/runtime/materialize.go` | 按方言生成脚本：bash（`mktemp -d` / `trap` / `cp`）或 **PowerShell**（`New-Item` / `Copy-Item` / `try-finally` / `exit $flowxExit`） |
| 方言判定 | `materialize.go: pickScriptDialect` | **脚本方言必须匹配真正解释它的 shell**：docker/k8s 恒为 bash（容器里是 Linux）；local 看执行器 `config.shell`（只认字面量 `pwsh` / `powershell`） |
| 执行 | flowx `executor/local/local.go` 的 `createCommand` | `runtime.GOOS == "windows"`：shell 为 `pwsh`/`powershell` → `pwsh -Command`，否则 `cmd /C`（**没有 bash/sh 分支**） |

要点与坑：

- **local 执行器在 Windows 上默认已是 `shell: pwsh`**（Studio 启动时补默认值，只补未配置的）。
  要改回 cmd：执行器页面把 local 的 `shell` 显式设成 `cmd`——那样只能跑内联节点。
- **节点工作目录在 Studio 数据目录下**（`<data.dir>/node-work/flowx-node-<guid>`），
  不用 `%TEMP%`：宿主可能限制临时目录（沙箱/ACL），建目录会被拒。
- **节点进程只能写工作区**：`output_dir` 之类路径要落在工作区内
  （写用户主目录会 `PermissionError`）。
- 物化脚本里 `exit $flowxExit` 是必需的：`pwsh -Command` 只认**最后一条语句**的结果，
  finally 块在末尾会把退出码抹成 0。
- 节点包自身的 POSIX 假设（历史坑）：共享客户端 `flowx_client.py` 曾直接引用
  `signal.SIGHUP`（Windows 没有）→ 节点一提交远程任务就 `AttributeError`；
  现在按 `getattr(signal, "SIGHUP", None)` 取可用信号。
- 重依赖节点包（torch/diffusers 那批）仍然只能走 **docker 执行器**；本地能跑的是
  纯 stdlib / 只走 HTTP 调推理服务的那批。

三条出路（现状）：

1. **local + pwsh**（本机默认）：节点包可直接跑，纯 stdlib 节点够用。
2. **配 docker 执行器**（节点包的原生形态）：重依赖节点包用这条，节点上写
   `config.executor: {type: docker, ref: <实例>}`。
3. **内联 pwsh 节点 + 外部脚本桥接**（不需要节点包时）：见下。

### 内联 pwsh 节点模板（Windows 可用）

每个内联节点跑一条命令，stdout 打印 `flowx-yaml` 围栏块，下游用 `{{ 上游.字段 }}` 取值：

```yaml
Executors:
  local-pwsh:
    type: local
    config:
      shell: pwsh
      timeout: 1800s
Nodes:
  Ensure:
    name: 健康检查
    executor: local-pwsh
    steps:
      - name: health
        run: |
          & 'D:\path\python.exe' 'D:\path\bridge.py' health --url 'http://127.0.0.1:8101' --token 'xxx'
    extract:
      type: codec-block
```

内联 pwsh 节点实战约束（每条都是踩过的坑）：

| 现象 | 真因 | 处理 |
| --- | --- | --- |
| `管道元素中 '&' 后面的表达式生成了无效对象` | `Executors.<名>.config.env` 的变量**没进到进程环境**，`$env:XXX` 展开成空 | 别依赖执行器 env，路径/URL/token **写成命令字面量** |
| `unrecognized arguments: --url ...` | 脚本用 argparse，全局选项必须放在子命令**前面** | 给每个子命令也挂一份全局选项（`parents=[common]`），两个位置都能用 |
| `Expecting ',' delimiter: ... char N`（N≈JSON 长度） | `--inputs '{...}'` 的 JSON **少写一个 `}`** | 写完手工数括号，`{"$id": "..."}` 这类嵌套最容易漏外层 |
| `PermissionError: 拒绝访问 C:\Users\<用户>\xxx` | 执行器进程在用户目录没有建目录权限 | 输出落工作区，别用 `~/xxx` |
| `节点 X 参数 y 的绑定 {{ A.z }} 无法解析` | 图里 X **没有 A 的入边**，两节点并行起跑，上游还没产出 | 给引用上游输出的节点补图边（`A --> X`） |
| `$` 被 shell 吞掉 | 命令里的 `$id` 在双引号里会被展开 | JSON 整体用**单引号**包裹（`--inputs '{...}'`） |

### 图边与绑定的先后依赖

数据走 `config.params` 绑定，但**执行顺序只由 Graph 的边决定**。引用了上游输出的节点
必须在图上位于其上游，否则并行起跑、绑定拿不到值（报「无法解析」或拿到空串）。
典型：健康检查节点同时给「加载」和「空 Latent」供 `service_url` 时，**两个下游都要有它的入边**。

## 接入推理服务（算子侧）

节点包最终都落到推理服务的算子运行时（`POST /graph` / `POST /op` / `POST /jobs`）。
直接用 REST 编排（不走节点包）时：

- **算子名带 `@版本戳`**：服务端把插件算子注册成 `sd.sample@98b61fdbdda8` 这种形式，插件升级后缀就变。写死版本号会在插件更新后报 `unknown op`。**先 `GET /ops` 拿注册表，按基名（去掉 `@` 后缀）解析当前完整名**。
- **算子图格式**：`{"nodes": {"1": {"op": "<算子名>", "inputs": {...}}}}`；同图内引用上游产物用 `["节点号", "端口名"]`。
- **跨节点/跨调用引用对象用 `{"$id": "<对象id>"}`**（`POST /op` 的写法）。
- **长任务走异步**：`POST /jobs` → `job_id`，轮询 `GET /jobs/{id}` 看 `status`/`progress`（`{current,total,percent}`）；`done` 时 `result` 与 `POST /graph` 同构。同步 `POST /graph` 只适合秒级任务。
- **下载产物**：`GET /images/{image_id}` 取 PNG（`?thumb=N` 取 JPEG 缩略图）。
- **对象有 TTL**（默认 1 小时，`OBJECT_TTL_SECONDS`）：跑完立刻下载，别隔久再取图。
- **令牌**：`INFERENCE_TOKEN` 是服务端必填项，客户端一律 `Authorization: Bearer <token>`。本地部署拿不到时可以从服务进程环境里读（Windows 用 psutil 读 `uvicorn app.main:app` 进程的 environ）。

## REST API（脚本化调用）

CLI 覆盖不到的编排场景走 REST（Base `http://127.0.0.1:8080`）：

| 任务 | 请求 |
| --- | --- |
| 导入/创建工作流 | `POST /api/v1/workflows`，body `{"name":..., "yamlConfig":"<整份 YAML 字符串>", "status":"draft"}` |
| 运行 | `POST /api/v1/workflows/:id/run` → `{"data":{"executionId":N}}` |
| 轮询执行 | `GET /api/v1/executions/:id` → `status` / `metadata` / `errorMessage` |
| 更新工作流 | `PUT /api/v1/workflows/:id`（同 body，省略字段保留原值） |
| 删除工作流 | `DELETE /api/v1/workflows/:id` |

- 认证：`Authorization: Bearer <token>`，token 在 `<data-dir>/auth.token`（CLI 自动读，脚本要自己带）。
- 节点级日志在 studio.db 的 `execution_logs` 表；**消息可能是 GBK 字节**（`cast(message as blob)` 读出再 gbk 解码，否则中文报错全是乱码）。
- 调试别整份 dump 工作流列表：响应里带每条工作流的完整 YAML。

## 典型流程

0. `server status` 确认 server 运行中；若 `stopped` 则 `server start`
1. `node list --json` 查询可用节点 → 按「Workflow YAML 最小契约」生成 YAML 写入临时文件
2. `workflow create --name ... --file wf.yaml`（失败则按 stderr 修正重试）
3. 需要新节点时：用 flowx-node-dev skill 编写节点包并 import → 回到第 2 步
4. 需要用户决策时：直接在对话中向用户提问
5. `workflow run --id <N> --follow` 执行并跟随日志
6. 执行后排查/取数：`execution get`（metadata）、`execution nodes`（节点返回）、`execution logs`（节点日志）
7. 需要在已结束的执行上追加节点继续跑：`execution yaml --id <E> > snap.yaml` 导出快照 → 编辑（新节点写编写态即可）→ `execution continue --id <E> --file snap.yaml --follow`；只想从某个节点重跑则用 `--from <节点ID>`
8. 在对话中向用户汇报执行结果
