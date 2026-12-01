# 流水线 YAML 快照 + 撤回 — 实施契约

> 版本：v1（2026-12 探查产出）。本文是三个并行实施节点（Backend / CLI / UI）的唯一事实来源，
> 实现与本文冲突时以本文为准；发现本文与代码现实冲突时，先停下核对 file:line 再动手。
>
> 范围（产品决策已定，不再讨论）：
> - workflow 的 `yamlConfig` 每次变更留快照；execution 的运行时快照（`runtime_yaml`）每次变更留快照。
> - 列表 / 查看 / diff / 撤回（restore）。保留每对象最近 **100** 版。
> - **append-only**：撤回 = 追加一条 `source=restore` 的新版本（"撤回的撤回"天然成立，不物理回滚版本链）。
> - execution 快照撤回 = 两步法：① 快照写回目标版本；② 变更节点及其下游用既有 `ResetFromNode` 重置；
>   running/pending/paused 的执行拒绝撤回。
> - **不**覆盖：节点包 import、执行器配置（表结构与 API 预留扩展点，但本期不埋点）。

---

## 0. 现状调查结论（file:line 证据，实现前先读一遍）

### 0.1 `workflows.yaml_config` 的全部写入口

| # | 落点 | 说明 |
|---|---|---|
| W1 | `internal/service/workflow.go:283`（`Create`，INSERT 在 :292-296） | 画布新建 / `workflow create` / `workflow update --file` 之外的一切创建路径 |
| W2 | `internal/service/workflow.go:331`（`Update`，UPDATE 在 :348-354） | **唯一**更新入口。上游汇聚了三条前端链路 + CLI：见下 |

W2 的上游（全部经由 HTTP `PUT /api/v1/workflows/:id` → `handler.Update`（`internal/handler/workflow_handler.go:132`））：

| 上游 | 位置 | 触发时机 |
|---|---|---|
| 画布节点参数写回 | `web/src/features/workflow-canvas/WorkflowCanvas.tsx:550`（`persistNow`）→ :582（`handleNodeParamsChange`，800ms 防抖 :598） | 节点 widget 改参（滑杆等连续触发被防抖合并为一次 PUT） |
| Param 面板保存 | `web/src/features/workflow-canvas/WorkflowConfigPanel.tsx:53`（`handleSave`）+ 自动保存 effect（:95-105） | 参数 tab 保存 / autoSave 定时 |
| CLI 全量更新 | `internal/cli/workflow.go:159`（`workflow update`，读现有记录合并后 PUT） | 命令行 |

结论：**服务层 `Create`/`Update` 两个函数就是全部埋点**，前端与 CLI 无需任何改动即被覆盖。
其它不写 yaml_config 的入口（无需埋点）：`SetPinned`（`workflow.go:386`，只写 pinned）、
`Delete`（`workflow.go:369`，需顺带清理快照，见 §2.4）。

### 0.2 `executions.runtime_yaml` 的全部写入口

| # | 落点 | 时机 |
|---|---|---|
| E1 | `internal/service/workflow.go:910`（`runWorkflow` 内 `UPDATE executions SET runtime_yaml=?`） | 执行启动（t=0 冻结初始快照，已展开 nodeRef + 注入运行时上下文） |
| E2 | `internal/service/workflow.go:80`（`saveRuntimeSnapshot`，经 `rt.SetExportHandler` 注册，`internal/runtime/adapter.go:206`） | 执行**完成**（adapter.go:398 `WorkflowFinish`）与**暂停**（adapter.go:422 `WorkflowPaused`）统一回调；另有 `PauseExecution` 的立即导出（`workflow.go:684-688`）也调它——钩子挂在 saveRuntimeSnapshot 一处即全覆盖 |
| E3 | `internal/service/workflow.go:609`（`updateExecutionGraph`，快照持久化在 :654-658） | `ContinueExecution`（:456，`continue` 带 yaml）与 `UpdateExecutionSnapshot`（:477，`continue --no-run`）共用 |
| E4 | `internal/service/workflow.go:508`（`ResetExecutionFromNode`，快照持久化在 :534-536） | `POST /executions/:id/reset-from-node`（handler :326-348） |

既有读取面（restore 会复用，不要另起炉灶）：
`GetExecutionYAML`（`workflow.go:779`，`StripRuntimeSections` 剥离 runtime 段——`internal/runtime/snapshot.go:11`）、
`executionMetadataValues`（`workflow.go:791`）、`pruneResetNodesMetadata`（`workflow.go:572`）、
`Adapter.LoadExecution`（`internal/runtime/adapter.go:213`）、`Adapter.UpdateExecutionConfig`（:247）、
`Adapter.ResetFromNode`（:258）、`Adapter.ExportExecutionConfig`（:300）。

引擎侧 `ResetFromNode` 语义（`flowx/dag/workflow_impl.go:643`）：BFS 正向边（排除循环回边）重置起点+全部下游的
运行时状态与历史提取 → 未执行态；重置后 `DeriveStatusFromNodes` → 可修改，`UpdateConfig` 才允许改这些节点
（`flowx/runtime_reset.go:20`：**与 UpdateConfig/Rerun 一样要求非运行中状态**）。真机验证先例见 exec 2109
（重置后 UpdateConfig 改参数 + Rerun，上游 SUCCESS 复用）。

### 0.3 数据库与迁移机制

- SQLite（modernc 驱动，无 CGO）：`internal/db/db.go:27`（`New`）。**`MaxOpenConns(1)`**（db.go:33）
  串行化进程内写事务 → 服务层用 `Beginx()` 包多语句事务没有死锁风险。
- 迁移：`internal/db/migrations/*.sql`（go:embed，`db.go:75` `runMigrations`），文件名 `NNN_描述.sql`，
  版本号解析取 `_` 前缀数字，事务内执行并记入 `schema_migrations`。**当前最新 014**，新迁移用 **015**。
- 无外键约束冲突风险：新表 object_id 多态指向两张表，**不建 FK**（SQLite 无法条件外键）；
  workflow 删除时由服务层显式删快照（executions 本仓库从不删除——全仓无 `DELETE FROM executions`）。
- model 层组织：全部模型集中在 `internal/model/model.go`（带 `db:"..."` tag 供 sqlx）；
  服务层一个领域一个文件（`internal/service/*.go`）；handler 路由集中在各 handler 的 `RegisterRoutes`。

### 0.4 CLI 组织

- cobra：根命令 `cmd/flowx-studio/main.go:53`；客户端子命令在 `internal/cli/`，
  注册于 main.go:84-91（`rootCmd.AddCommand(cli.NewXxxCmd())`）。
- 全局 flag：`--server` / `--json` / `--schema`（main.go:64-66，绑定为 `internal/cli/client.go:31-34` 的包级变量）。
- HTTP 客户端：`internal/cli/client.go:60`（`do(ctx, method, path, query, body)`，自动带
  `Authorization: Bearer`（FLOWX_STUDIO_AUTH_TOKEN 或 `<data-dir>/auth.token`）与 `/api/v1` 前缀。
- 输出：`printData`（client.go:136）——`--json` 时缩进打印原始 data；否则走 human 回调。
  表格用 `printTable`（client.go:149）。错误用 `fail()`（client.go:117）。
- `--schema`：`internal/cli/schema.go:220`（`maybePrintSchema("命令路径")`），schema 字面量在同文件 map 里。

### 0.5 前端组织

- API service：`web/src/services/workflowService.ts`（axios 封装，响应拦截器抛 `ApiError{status}`——
  `web/src/services/api.ts:15`）；类型在 `web/src/types/*.ts`。
- 画布保存链路：§0.1 W2 上游表。
- 页面骨架：`web/src/pages/WorkflowCanvasPage.tsx`。
  - tab 机制：`EditingTab = 'params'|'yaml'|'metadata'`（:24）、`PlaybackTab = 'logs'|'metadata'|'yaml'|'nodes'`（:25）；
    `editingTabs`/`playbackTabs` 数组（:29-38）驱动桌面右侧面板 + 移动端底部标签栏（:463-480）；
    内容分发在 `renderTabContent`（:417-428），tab 内容容器 key 形如 `editing-${activeTab}` / `playback-${activeTab}`
    （**渲染期归一化**注释 :101-112 是历史事故教训，新 tab 直接加进两个数组即可被归一化覆盖）。
  - 回放态判定 `isPlayback = !!selectedExecutionId`（:97）；执行数据来自 `useExecutionStore`。
- 现成组件：
  - YAML 高亮：`web/src/components/YamlViewer.tsx` 用 **react-syntax-highlighter 的 PrismLight**，
    已按需注册 yaml 语言（`SyntaxHighlighter.registerLanguage('yaml', ...)`）——diff 视图照抄此模式注册
    prism 的 `diff` 语言即可，**无需新增前端依赖**。
  - 二次确认：`web/src/hooks/useConfirm.tsx`（`const { confirm, dialog } = useConfirm()`；
    `danger: true` 时受系统偏好 confirmBeforeDelete 控制）。
  - toast：`web/src/stores/toastStore.ts`（`toast.success/error/info`）。
  - tab 内容动画：`web/src/features/workflow-canvas/AnimatedTabContent.tsx`。
- i18n：`web/src/i18n/locales/zh-CN.ts` 与 `en-US.ts` 两份**必须同步加 key**（canvas.* 下已有 tab* 先例）。
- ⚠️ 架构红线（AGENTS.md）：快照属于通用工作流概念（不涉节点生态），放 Studio 核心合规；
  但 UI **不得**引入任何节点生态专有路径/概念。

### 0.6 无现成 diff 组件

Go 侧与 web 侧都没有 diff 工具（`grep diff` 仅命中无关文件；go.mod 无 diff 库）。
**决策：后端手写行级 LCS（`internal/service/yaml_diff.go`，Myers/LCS DP 均可），输出 unidiff 文本 + stat；
前端用 prism diff 语言渲染。理由：三个并行分支共享 go.mod，新增 Go 依赖必然合并冲突；~100 行 LCS + 单测
成本远低于协调依赖。**

---

## 1. 数据模型

### 1.1 迁移文件

新建 `internal/db/migrations/015_workflow_yaml_snapshots.sql`（提交后由 `db.New` 启动时自动执行，
无需手工步骤；`:memory:` 测试库同样自动迁移）：

```sql
-- YAML 快照历史：workflow 模板与 execution 运行时快照的 append-only 版本链。
-- object_type='workflow'  → object_id = workflows.id，yaml_content = 全量模板 yaml_config；
-- object_type='execution' → object_id = executions.id，yaml_content = 剥离 runtime 段后的快照。
-- object_id 多态指向两张表，不建外键；workflow 删除由服务层显式清理（见 §2.4）。
CREATE TABLE workflow_yaml_snapshots (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    object_type  TEXT    NOT NULL CHECK (object_type IN ('workflow', 'execution')),
    object_id    INTEGER NOT NULL,
    revision     INTEGER NOT NULL,              -- 对象内单调递增，从 1 开始；剪枝后允许出现空洞
    yaml_content TEXT    NOT NULL,
    yaml_sha256  TEXT    NOT NULL,              -- yaml_content 的 hex sha256（64 字符），去重键
    source       TEXT    NOT NULL DEFAULT 'edit', -- 见 §1.3 枚举
    note         TEXT,                            -- 用户/系统备注（restore 自动写 "restored from rev N"）
    size_bytes   INTEGER NOT NULL DEFAULT 0,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wys_object_revision
    ON workflow_yaml_snapshots (object_type, object_id, revision);
CREATE INDEX IF NOT EXISTS idx_wys_object_recency
    ON workflow_yaml_snapshots (object_type, object_id, id DESC);
```

### 1.2 model（加进 `internal/model/model.go`）

```go
// WorkflowYAMLSnapshot YAML 快照（workflow 模板 / execution 运行时快照通用）
type WorkflowYAMLSnapshot struct {
    ID          int64     `json:"id" db:"id"`
    ObjectType  string    `json:"objectType" db:"object_type"` // workflow | execution
    ObjectID    int64     `json:"objectId" db:"object_id"`
    Revision    int64     `json:"revision" db:"revision"`
    YAMLContent string    `json:"-" db:"yaml_content"` // 列表接口不返回（大字段）
    YAMLSha256  string    `json:"sha256" db:"yaml_sha256"`
    Source      string    `json:"source" db:"source"`
    Note        string    `json:"note,omitempty" db:"note"`
    SizeBytes   int       `json:"size" db:"size_bytes"`
    CreatedAt   time.Time `json:"createdAt" db:"created_at"`
}

// DiffStat 行级 diff 统计
type DiffStat struct {
    Added   int `json:"added"`
    Removed int `json:"removed"`
}
```

### 1.3 source 枚举（写入方必须用其中的值）

| object_type | source | 产生场景 |
|---|---|---|
| workflow | `create` | W1 |
| workflow | `edit` | W2（画布参数写回 / Param 面板 / `workflow update`） |
| workflow | `restore` | 撤回（经 W2 通道写入，见 §4.1） |
| execution | `run` | E1（执行启动初始快照） |
| execution | `finish` | E2（完成/暂停导出；多数被去重吞掉，见 §3.2） |
| execution | `continue` | E3 且调用方是 `ContinueExecution`（带 yaml 续跑） |
| execution | `edit` | E3 且调用方是 `UpdateExecutionSnapshot`（`--no-run` 仅改图） |
| execution | `reset` | E4（reset 后导出；因 runtime 段剥离，通常与上一版同内容 → 去重吞掉） |
| execution | `restore` | 撤回（§4.2） |

### 1.4 快照内容口径（关键决策，勿偏离）

- **workflow**：存 PUT 进来的 `yamlConfig` 原文（用户所见即所得）。
- **execution**：存 `runtime.StripRuntimeSections()` 之后的 YAML（与 `execution yaml` 命令输出、
  回放态画布渲染口径一致）。**去重也按这份剥离后内容的 sha256** —— 这样 E1（run）与 E2（finish）
  内容相同时自动合并为一个版本，E4（reset）不改图结构时同样静默。
- **不回填历史**：功能上线前产生的 workflow/execution 没有快照，list 返回空数组、restore 404；
  `executions.runtime_yaml` 已有值不动。

---

## 2. 服务层设计（新文件 `internal/service/snapshot.go` + `internal/service/yaml_diff.go`）

```go
type SnapshotService struct {
    db *db.DB
}

func NewSnapshotService(database *db.DB) *SnapshotService

// Record 在对象内容写入的同一事务里追加版本（revision = MAX+1），
// sha256 与该对象最新版本相同则跳过（返回 inserted=false）。
// prune 在同一事务内执行（见 §6）。ctx 为 nil 时走 s.db 直连（无外部事务的埋点用）。
func (s *SnapshotService) Record(tx *sqlx.Tx, objectType string, objectID int64,
    yamlContent, source, note string) (inserted bool, err error)

func (s *SnapshotService) List(objectType string, objectID int64, page, pageSize int,
    withStat bool) (*model.PaginatedResponse, error)   // item 不含 yaml_content；withStat=true 时附 diffStat（vs 上一版）

func (s *SnapshotService) Get(objectType string, objectID int64, revision int64) (*model.WorkflowYAMLSnapshot, error) // 含 yaml_content；404 → ErrSnapshotNotFound

func (s *SnapshotService) Latest(objectType string, objectID int64) (*model.WorkflowYAMLSnapshot, error)

func (s *SnapshotService) Diff(objectType string, objectID int64, from, to int64, context int) (*DiffResult, error)
// from/to = 0 的语义：to=0 → 与对象"当前活内容"比较（workflow=workflows.yaml_config；
// execution=StripRuntimeSections(runtime_yaml)）；from=0 → to 的前一版（to 也是 0 时取最新版）。
// 都解析不到对应内容 → ErrSnapshotNotFound。
// 任一侧行数 > 2000 时 diff 字段返回 ""，truncated=true，diffStat 仍计算（降级）。

func (s *SnapshotService) Prune(objectType string, objectID int64, keep int) (int64, error)

var ErrSnapshotNotFound = errors.New("snapshot not found")
```

`DiffResult`（json）：`{ fromRevision, toRevision, fromSha256, toSha256, diffStat: {added, removed}, diff: "<unidiff>", truncated }`。

### 2.1 yaml_diff.go 契约

- 输入两段文本 → 按行（`\n` split，保留结尾换行语义）LCS → 产出：
  1. unidiff 文本（默认 3 行上下文，`--context` 可调 0~10），文件头固定两行
     `--- rev <from>` / `+++ rev <to>`（to=0 时为 `+++ current`），hunk 头 `@@ -a,b +c,d @@`；
  2. `DiffStat{Added, Removed}`（`+`/`-` 行计数）。
- **不做语义 diff / YAML 结构 diff** —— 行级足够（快照本来就是整文件文本）。
- 必须对相同输入 100% 确定性（map 不参与，纯序列算法）。

### 2.2 事务边界总则

- `Record` 设计为 **可传入外部事务**：workflow Create/Update 与快照插入同事务（同成功同失败）；
  execution 各埋点（异步 goroutine/事件回调里）走 `Record(nil, ...)` 单语句自提交，**失败仅 `log.Printf` 不阻断执行主流程**。
- 事件总线发布、审计记录一律在事务提交**之后**（保持现有行为顺序）。

### 2.3 依赖注入

`WorkflowService` 增加 `SetSnapshots(*SnapshotService)`（模仿现有 `SetAudit`，`workflow.go:94`）；
为 nil 时（旧测试构造 `&WorkflowService{...}` 字面量，见 `workflow_revision_test.go:25`）所有埋点**静默跳过**，
不 panic。

### 2.4 级联清理

`WorkflowService.Delete`（`workflow.go:369`）在删除 workflow 的同事务里追加：
`DELETE FROM workflow_yaml_snapshots WHERE object_type='workflow' AND object_id=?`。
executions 不删除，无需处理。

---

## 3. 写入口埋点清单（逐个落点，实施时逐条打勾）

> 「事务内」= 与对象写操作同一 `Beginx` 事务；「事务外」= 单语句自提交，失败仅记日志。

### 3.1 workflow（同一分支：Backend）

| ✓ | 落点 | 时机 | 事务 | 去重 |
|---|---|---|---|---|
| ☐ | `internal/service/workflow.go:292`（`Create`） | INSERT workflows 成功后、返回前 | **事务内**（把 :292-296 的 INSERT 与 Record 包进一个 tx） | Record 内部判（首次必插入） |
| ☐ | `internal/service/workflow.go:348`（`Update`） | UPDATE workflows 成功后、事件发布前 | **事务内**（UPDATE + Record 同 tx；乐观锁检查仍在 tx 外先做，行为不变） | sha256 对比该对象最新版 |
| ☐ | `internal/service/workflow.go:370`（`Delete`） | DELETE workflows 同事务 | 事务内 | —（级联清理） |

Update 埋点伪代码（保持 ErrWorkflowConflict 语义与 audit/event 时序不变）：

```go
// Update 内，替换 :347-355 的裸 Exec
tx, err := s.db.Beginx(); ... defer 无 —— 显式 Commit/Rollback
if _, err := tx.Exec(`UPDATE workflows SET ... WHERE id = ?`, ...); err != nil { tx.Rollback(); return ... }
if s.snapshots != nil {
    if _, err := s.snapshots.Record(tx, "workflow", id, req.YAMLConfig, s.snapshotSource, ""); err != nil {
        tx.Rollback(); return fmt.Errorf("failed to record snapshot: %w", err)
    }
}
if err := tx.Commit(); err != nil { return ... }
req.ID = id
s.auditRecord(...); s.eventBus.Publish(...)   // 提交后，原样保留
```

`s.snapshotSource` 默认 `"edit"`；`RestoreWorkflowSnapshot` 内部走同一条 UPDATE+Record 路径但传 `"restore"`
（实现为一个共享私有函数 `applyWorkflowUpdate(id, req, source)`，`Update` 与 restore 都调它 —— **不要**
让 restore 调公开 `Update` 再事后改 source）。

### 3.2 execution

| ✓ | 落点 | 时机 | 事务 | source |
|---|---|---|---|---|
| ☐ | `internal/service/workflow.go:910`（`runWorkflow` 初始快照 UPDATE 之后） | 执行启动 goroutine 内 | 事务外 | `run` |
| ☐ | `internal/service/workflow.go:85-93`（`saveRuntimeSnapshot`，完成/暂停回调） | `UPDATE executions SET runtime_yaml` 成功后 | 事务外 | `finish` |
| ☐ | `internal/service/workflow.go:654-658`（`updateExecutionGraph` 尾部） | 导出新快照成功后 | 事务外 | 参数化：`ContinueExecution`(:456) 传 `continue`；`UpdateExecutionSnapshot`(:477) 传 `edit`（给 `updateExecutionGraph` 加一个 source 参数） |
| ☐ | `internal/service/workflow.go:534-536`（`ResetExecutionFromNode` 尾部） | reset 后导出成功 | 事务外 | `reset` |
| ☐ | §4.2 restore 流程第 5 步 | 两步法持久化事务内 | 事务内 | `restore` |

E1~E4 埋点统一模式（失败不阻断执行）：

```go
if s.snapshots != nil {
    stripped := runtime.StripRuntimeSections(snapshot)
    if _, err := s.snapshots.Record(nil, "execution", execID, stripped, "finish", ""); err != nil {
        log.Printf("[snapshot] record execution %d failed: %v", execID, err)
    }
}
```

注意 `saveRuntimeSnapshot`（:80）本身已是 E2 的集中点且完成/暂停都走它 —— E2 只需在函数尾部加 Record；
E1/E3/E4 是各自独立的写点，逐一添加。

---

## 4. restore 两步法实现要点

### 4.1 workflow 撤回（`RestoreWorkflowSnapshot(workflowID int64, revision int64, note string) (*model.Workflow, error)`）

1. `wf := s.Get(workflowID)` → 404。
2. `target := snapshots.Get("workflow", workflowID, revision)` → `ErrSnapshotNotFound` → 404。
3. 组装 `req := &model.Workflow{Name: wf.Name, Description: wf.Description, Intent: wf.Intent,
   Status: wf.Status, YAMLConfig: target.YAMLContent, BaseRevision: wf.Revision}` ——
   **只恢复 yamlConfig，其余字段维持当前值**；BaseRevision 用当前 revision 走既有乐观锁
   （并发编辑时 restore 得到 409 而不是静默覆盖，与画布行为一致）。
4. 调内部 `applyWorkflowUpdate(id, req, "restore")`：**既有 `validator.ValidateWorkflow` 会跑**——
   旧 YAML 不满足当前校验规则时 restore 失败 400（这与"用户手工粘贴旧 YAML"同语义，可接受，文档写明）。
   成功路径里 Record 写入 `source=restore`、note 自动填 `"restored from rev <R>"`（调用方传了 note 则用调用方的）。
   去重命中（目标内容 == 当前内容）→ 不产生新版本，接口返回 `restored:true, deduped:true`。
5. 发布 `workflow.updated`（复用 Update 现有行为）。**不需要**重置任何执行——执行快照与模板解耦（§0.2）。

### 4.2 execution 撤回（`RestoreExecutionSnapshot(execID int64, revision int64, nodeOverride string) (*RestoreExecutionResult, error)`）

```go
type RestoreExecutionResult struct {
    ResetNodes []string `json:"resetNodes"` // 被重置的节点（BFS 序并集）
    Revision   int64    `json:"revision"`   // 本次 restore 产生的新版本号；去重时为 0
    Deduped    bool     `json:"deduped"`
}
```

步骤（**顺序不可换**）：

1. `exec := s.GetExecution(execID)` → 404。
2. 状态闸门：`exec.Status ∈ {running, pending, paused}` → 返回 `ErrExecutionRunning`（新哨兵错误）→ HTTP **409**，
   message 沿用 `workflow.go:518` 的措辞（"paused executions use resume"）。终态（success/failed/cancelled）放行。
3. `exec.RuntimeYAML` 为空 → 400（沿用 :520 措辞）。`target := snapshots.Get("execution", execID, revision)` → 404。
4. **LoadExecution 当前快照**：`s.runtime.LoadExecution(ctx, execID, *exec.RuntimeYAML, s.executionMetadataValues(exec))`
   （与 `updateExecutionGraph:629` 同款；实例总是从 DB 重建，内存态可随意丢弃 = 天然回滚基础）。
5. **计算受影响节点集**（新私有函数 `affectedNodes(currentStripped, targetStripped string) (resetRoots []string, err error)`）：
   - `gopkg.in/yaml.v3` 解析两侧 → 取 `Nodes`（兼容小写 `nodes`）map。
   - 对并集逐节点：仅在 current（将被删除）→ affected；仅在 target（新增）→ **不算** affected
     （当前图中无状态可重置，UpdateConfig 会以 idle 新增）；两侧都有且**去掉 `runtime` 键后**
     `json.Marshal` 规范化 JSON 不等 → affected。
   - resetRoots = affected ∩ current 图中"没有来自其他 affected 节点的入边"者（用 target 侧 Graph 文本行解析入边
     不可靠，**改用 current 侧 `Graph` 字段**：解析 `stateDiagram-v2` 行 `<A> --> <B>` 构建边集；
     解析失败 → 返回错误让 restore 明确失败 400，**禁止**退化为"全部重置"——那会误伤上游复用语义）。
   - `nodeOverride != ""` 时跳过自动计算，直接以该节点为唯一 root（供 CLI/高级用户指定起点）。
6. **逐 root 调引擎重置**：`s.runtime.ResetFromNode(ctx, execID, root)`（adapter.go:258，幂等——
   已清态节点重复重置无害），并集记入 `resetNodes`。
7. **写回目标图**：`s.runtime.UpdateExecutionConfig(ctx, execID, target.YAMLContent)`（adapter.go:247）。
   重置后节点已可修改，engine UpdateConfig 的"已执行节点不可改/删"限制不再拦截。
   target 内容是剥离 runtime 段的（§1.4），不含状态噪音。
8. **导出并持久化（一个事务）**：
   `snapshot := s.runtime.ExportExecutionConfig(execID)`（adapter.go:300，含保留下来的节点终态）→
   `tx := s.db.Beginx()`：
   - `UPDATE executions SET runtime_yaml=? WHERE id=?`（=完整 snapshot）；
   - `UPDATE execution_nodes SET status='pending', started_at=NULL, completed_at=NULL, duration_ms=NULL,
      output=NULL, error=NULL WHERE execution_id=? AND node_id IN (resetNodes)`（复刻 `workflow.go:545-553`）；
   - metadata 清理：复用 `s.pruneResetNodesMetadata(execID, resetNodes)`（`workflow.go:572`，内部自管 DB 写——
     若要纳入同一事务需把它的 `s.db.Exec` 改为收 tx；**允许**保持其现状独立执行，二选一，实现者自定并在 PR 注明）；
   - `snapshots.Record(tx, "execution", execID, StripRuntimeSections(snapshot), "restore", note)`。
   Commit。
9. 发布 `execution.updated` 事件（复刻 `workflow.go:604-609`，前端回放画布自动增量刷新）+ audit。
10. **失败回滚语义**：第 6~7 步只动内存实例（下次 LoadExecution 自动从 DB 重建，无残留）；
    第 8 步一个事务原子生效或整体不生效。因此任何一步失败：DB 永远停在 restore 前状态，
    直接把错误返回给调用方即可，无需补偿逻辑。

> ⚠️ 已知边界：若 target 版本删除了 current 中某节点、而该节点在 current 图中被**未受影响的已执行节点**依赖
> （边结构怪异），engine UpdateConfig 可能拒绝。此时 restore 失败 400，错误原文透传 —— 属预期保护行为，
> 不做兜底强删。

---

## 5. HTTP API 契约

路由注册进 `internal/handler/workflow_handler.go` 的既有两组（`RegisterRoutes` :36-73 的
`workflows` / `executions` Group），**不需要动 `cmd/flowx-studio/main.go`**。
统一响应壳 `Response{code, data, message}`（`internal/handler/common.go`）。

### 5.1 workflow 快照

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/workflows/:id/snapshots?page=1&page_size=50&with_stat=true` | 版本列表（新→旧） |
| GET | `/api/v1/workflows/:id/snapshots/:revision` | 单版详情（含 yaml） |
| GET | `/api/v1/workflows/:id/snapshots/:revision/diff?against=<rev>` | diff；`against` 缺省=与当前活内容比；`against=0` 非法 |
| POST | `/api/v1/workflows/:id/snapshots/:revision/restore` | body 可选 `{"note":"..."}` |

**list 响应 data**（`PaginatedResponse`）：

```json
{ "items": [{
      "revision": 7, "source": "edit", "sha256": "3f9a…64hex", "note": "",
      "size": 8123, "createdAt": "2026-12-01T09:30:00Z",
      "diffStat": {"added": 12, "removed": 3}
    }],
  "total": 7, "page": 1, "pageSize": 50 }
```

`diffStat` 仅 `with_stat=true` 时返回（每项做一次与其前一版的 LCS，50 项 × ~200 行可接受；
分页 page_size 上限 100）。

**get 响应 data**：`{ "revision":7, "source":"edit", "sha256":"…", "note":"", "size":8123,
"createdAt":"…", "yaml":"Name: …" }`

**diff 响应 data**（`DiffResult`）：

```json
{ "fromRevision": 6, "toRevision": 7, "fromSha256": "…", "toSha256": "…",
  "diffStat": {"added": 12, "removed": 3},
  "diff": "--- rev 6\n+++ rev 7\n@@ -12,7 +12,9 @@\n…",
  "truncated": false }
```

**restore 响应 data**：`{ "id":12, "restored":true, "deduped":false, "revision":8 }`
（revision = 新产生的版本号；deduped=true 时 revision=0）

### 5.2 execution 快照

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/executions/:id/snapshots?page=…&page_size=…&with_stat=true` | 同 5.1 list（内容为剥离 runtime 段的快照） |
| GET | `/api/v1/executions/:id/snapshots/:revision` | 同 5.1 get |
| GET | `/api/v1/executions/:id/snapshots/:revision/diff?against=<rev>` | `against` 缺省=与 `executions.runtime_yaml` 剥离后比较 |
| POST | `/api/v1/executions/:id/snapshots/:revision/restore` | body 可选 `{"note":"…", "node":"B"}`（node 覆盖自动计算的 reset 起点） |

**restore 响应 data**：`{ "executionId":98, "restored":true, "deduped":false, "revision":4,
"resetNodes":["B","C","D"] }`

### 5.3 错误码（handler 层映射，参照 `workflow_handler.go` 现有风格）

| HTTP | 场景 |
|---|---|
| 400 | 参数非法（revision 非 int、page_size>100）；restore 时旧 YAML 校验失败 / 受影响节点集计算失败（原样透传 message）；execution 无 runtime 快照 |
| 404 | workflow / execution / revision 不存在（`ErrSnapshotNotFound`） |
| 409 | execution running/pending/paused 拒绝 restore（`ErrExecutionRunning`）；workflow restore 乐观锁冲突（`ErrWorkflowConflict`，已有映射 :130-133） |
| 500 | 其余 DB/导出错误 |

---

## 6. 保留 100 版的剪枝

- 常量 `const maxSnapshotsPerObject = 100`（snapshot.go）。
- **剪枝时机：每次 `Record` 插入成功后的同一事务内**：

```sql
DELETE FROM workflow_yaml_snapshots
WHERE object_type=?1 AND object_id=?2
  AND id NOT IN (SELECT id FROM workflow_yaml_snapshots
                 WHERE object_type=?1 AND object_id=?2
                 ORDER BY id DESC LIMIT 100)
```

  单表自子查询走 `idx_wys_object_recency`，代价 O(该对象版本数)，SQLite 单连接下无锁竞争。
- revision 出现空洞是预期（UNIQUE(object_type,object_id,revision) 只约束不重复，不要求连续）。
- `snapshot prune` CLI（§7）与 `SnapshotService.Prune` 是运维逃生口（keep < 100 时手动收缩），
  自动剪枝不受其影响。

---

## 7. CLI 契约（6 条命令，新文件 `internal/cli/snapshot.go`）

顶层命令组 `snapshot`（`cmd/flowx-studio/main.go:88` 附近追加一行
`rootCmd.AddCommand(cli.NewSnapshotCmd())`；`internal/cli/schema.go` 的 map 追加 6 个条目）。
全部走 §0.4 的 `do()`/`printData()`/`fail()`/`maybePrintSchema()` 管道。

### 7.1 `snapshot list`

```
flowx-studio snapshot list --type workflow|execution --id N [--page 1] [--page-size 50]
```

human 输出：

```
Snapshots of workflow 12 (total 3):
  rev  source    sha256(12)  size  created              stat
  3    restore   3f9a01b2…   8123  2026-12-01 09:30:02  +12/-3
  2    edit      91cc4d0e…   7980  2026-12-01 09:12:40  +1/-1
  1    create    0be3c6a7…   7951  2026-12-01 09:00:11  (first)
```

`--json`：

```json
{ "items": [ { "revision": 3, "source": "restore", "sha256": "3f9a…", "note": "restored from rev 1",
    "size": 8123, "createdAt": "2026-12-01T09:30:02Z", "diffStat": {"added":12,"removed":3} } ],
  "total": 3, "page": 1, "pageSize": 50 }
```

### 7.2 `snapshot get`

```
flowx-studio snapshot get --type execution --id 98 --revision 2
```

human：**YAML 原文直出 stdout**（与 `execution yaml` 一致，可 `> snap.yaml` 重定向），
元信息打 stderr。`--json`：

```json
{ "revision": 2, "source": "continue", "sha256": "…", "note": "", "size": 8123,
  "createdAt": "2026-12-01T09:20:00Z", "yaml": "Name: …" }
```

### 7.3 `snapshot diff`

```
flowx-studio snapshot diff --type workflow --id 12 [--from R1] [--to R2] [--context 3]
```

语义：`--to` 缺省 = 与当前活内容比；`--from` 缺省 = `--to` 的前一版（`--to` 也缺省时 = 最新版 vs 当前）。
human：unidiff 文本直出 stdout（`diff` 为空打印 `No differences`）；`--json` 输出 §5.1 DiffResult。

### 7.4 `snapshot restore`

```
flowx-studio snapshot restore --type workflow|execution --id N --revision R [--node <nodeId>] [--note "..."]
```

- `--type workflow`：只恢复 yamlConfig。409 = 乐观锁冲突（提示重试）。
- `--type execution`：两步法；`--node` 覆盖自动 reset 起点。
- human：`Restored workflow 12 to rev 7 (new revision 8, source=restore)` /
  `Restored execution 98 to rev 3; reset 3 nodes: B C D` / dedup 时
  `Content identical to rev 7; no new version recorded`。
- `--json`：`{ "restored": true, "deduped": false, "revision": 8 }`（execution 另有 `"resetNodes": [...]`）。
- 退出码：0 成功；1 业务失败（含 409/404，stderr 带 server message）；2 用法错误（既有约定）。

### 7.5 `snapshot latest`

```
flowx-studio snapshot latest --type execution --id 98
```

用途：脚本/Agent 判断"自上次检查后流水线有没有被改过"（比对 sha256）。human 一行或 `No snapshots`；
`--json`：`{ "revision": 3, "source": "restore", "sha256": "…", "createdAt": "…" }` 或 `{ "empty": true }`。

### 7.6 `snapshot prune`

```
flowx-studio snapshot prune --type workflow|execution --id N [--keep 100]
```

手动收缩（自动剪枝常态下无必要，供用户主动清理）。human：`Pruned 37 snapshots of execution 98 (kept 63)`；
`--json`：`{ "deleted": 37, "kept": 63 }`。

---

## 8. UI 契约（画布历史面板：时间线 + diff + 恢复）

### 8.1 文件落点

| 动作 | 文件 |
|---|---|
| 新建 | `web/src/services/snapshotService.ts`（六个 API 封装，签名风格照抄 workflowService.ts） |
| 新建 | `web/src/types/snapshot.ts`（SnapshotItem / DiffResult / DiffStat） |
| 新建 | `web/src/features/workflow-canvas/SnapshotHistoryPanel.tsx`（面板主体，props: `kind: 'workflow'|'execution'`；workflow id 取 store，execution id 由页面传入） |
| 新建 | `web/src/features/workflow-canvas/YamlDiffViewer.tsx`（unidiff 文本渲染：`PrismLight` + `registerLanguage('diff', ...)`，仿 `YamlViewer.tsx`） |
| 新建 | `web/src/features/workflow-canvas/SnapshotHistoryPanel.test.tsx`（vitest，mock snapshotService，参照同目录 `*.test.tsx` 的 `vi.mock` 模式） |
| 修改 | `web/src/pages/WorkflowCanvasPage.tsx`：`EditingTab` 加 `'history'`、`PlaybackTab` 加 `'history'`；`editingTabs`/`playbackTabs` 数组各加 `{ key:'history', labelKey:'canvas.tabHistory' }`；`renderTabContent` 加 case（editing → `<SnapshotHistoryPanel kind="workflow" />`；playback → `<SnapshotHistoryPanel kind="execution" executionId={selectedExecutionId} />`） |

### 8.2 状态来源

- workflow 面板：`getWorkflowSnapshots(workflowId, {with_stat:true})` / `getWorkflowSnapshotDiff` /
  `restoreWorkflowSnapshot`；恢复成功后 `getWorkflow(workflowId)` → `useWorkflowStore.setCurrentWorkflow`
  （画布重渲染走既有 setCurrentWorkflow 链路）。
- execution 面板：`getExecutionSnapshots(executionId, {with_stat:true})` / …Diff / `restoreExecutionSnapshot`；
  恢复成功后**不需要手动刷图**——服务端会发布 `execution.updated`，`executionStore` 既有订阅会同步
  回放画布；面板自身重新拉 list。

### 8.3 交互流程（实现顺序即用户动线）

1. 打开「历史」tab → GET list（with_stat=true）→ 时间线倒序：每行
   `rev N · source 徽标 · 相对时间 · size · +A/-R`。
2. 点击某行 → GET diff（workflow：`against` 缺省即 vs 当前；execution 同）→ `YamlDiffViewer` 展示，
   行上方显示 diffStat 与 from/to revision。
3. 「恢复到此版本」按钮 → `confirm({ danger: true, title: t('snapshot.restoreConfirmTitle'),
   message: <含 resetNodes 提示的文案> })` → POST restore。
4. 成功 → `toast.success(t('snapshot.restoreSuccess'))` → 重新拉 list（顶部出现 `source=restore` 新版本）→
   workflow 场景额外刷 currentWorkflow；execution 场景等 execution.updated 自动刷。
5. 失败 → `toast.error(err.message)`；**409（running 执行）** 用专用文案 t('snapshot.restoreRunningRejected')。

### 8.4 空态 / 错误态 / 边界

- list 空（含旧对象无快照）：居中灰字 `t('snapshot.empty')`，无 diff 区。
- list 加载失败：面板内错误条 + 重试按钮（不做 toast 轰炸）。
- `truncated=true` 的 diff：显示 `t('snapshot.diffTruncated')` 提示，仅展示 stat。
- restore 进行中：按钮 loading 态，防重复提交。
- **红线（AGENTS.md）**：本面板子树会被 AnimatePresence 卸载，**禁用 framer-motion `layoutId`**
  （tab 指示条用普通淡入）；面板文本全部走 i18n，不硬编码中文。

### 8.5 i18n key 清单（zh-CN.ts 与 en-US.ts 同步添加；canvas.* 与新增 snapshot.*）

```
canvas.tabHistory              历史 / History
snapshot.title                 快照历史 / Snapshot History
snapshot.empty                 暂无快照记录 / No snapshots yet
snapshot.listFailed            快照加载失败 / Failed to load snapshots
snapshot.retry                 重试 / Retry
snapshot.source.create         创建 / Created
snapshot.source.edit           编辑 / Edited
snapshot.source.restore        恢复 / Restored
snapshot.source.run            运行 / Run
snapshot.source.finish         完成 / Finished
snapshot.source.continue       续跑 / Continued
snapshot.source.reset          重置 / Reset
snapshot.rev                   版本 / Revision
snapshot.statAdded             +{{count}} 行 / +{{count}} lines
snapshot.statRemoved           -{{count}} 行 / -{{count}} lines
snapshot.diffEmpty             无差异 / No differences
snapshot.diffTruncated         内容过大，仅显示统计 / Too large, stats only
snapshot.diffLoadFailed        差异加载失败 / Failed to load diff
snapshot.restore               恢复到此版本 / Restore this version
snapshot.restoreConfirmTitle   恢复到版本 {{revision}}？/ Restore to revision {{revision}}?
snapshot.restoreConfirmMessage 将把{{target}}恢复为该版本内容并生成新版本记录 / This appends a new version restoring the target content
snapshot.restoreSuccess        已恢复并生成新版本 / Restored, new version recorded
snapshot.restoreFailed         恢复失败 / Restore failed
snapshot.restoreRunningRejected  执行正在运行，无法恢复 / Execution is running, restore rejected
snapshot.resetNodes            将重置节点 / Nodes to reset
```

---

## 9. 分支分工、验收清单与「不要动什么」

三个分支并行；**合并顺序：Backend 先合，CLI 与 UI 随后并行**（后两者只依赖 HTTP 契约 §5，可先照契约写好）。

### 9.1 Backend 分支

**动**：`internal/db/migrations/015_workflow_yaml_snapshots.sql`、`internal/model/model.go`（追加模型）、
`internal/service/snapshot.go`（新）、`internal/service/yaml_diff.go`（新）+ 各自 `_test.go`、
`internal/service/workflow.go`（§3.1/§3.2 六个埋点 + §2.3 SetSnapshots + §2.4 级联 + §4.1/§4.2 restore）、
`internal/handler/workflow_handler.go`（§5 路由）。
**不动**：`web/**`、`internal/cli/**`、`cmd/**`、既有迁移文件、`internal/runtime/**`
（StripRuntimeSections/Adapter 一行都不改）。
**完成动作**（AGENTS.md）：`go build`（后端-only 可跳前端编译）→ 重启 server → 强刷提示交给 UI 分支说明。

验收（可执行 + 期望）：

```bash
go test ./internal/service/ -run 'Snapshot|YamlDiff'          # 新单测全绿；含去重/剪枝/100 版上限/diff 确定性
go test ./...                                                 # 既有回归不破（重点 workflow_revision_test）
# server 重启后：
curl -s -X POST :8080/api/v1/workflows -d '{"name":"t","yamlConfig":"Name: t\nGraph: |\n  stateDiagram-v2\n    [*] --> A\nNodes:\n  A:\n    name: a\n"}'
# → 连续 PUT 3 次不同 yamlConfig → GET /workflows/:id/snapshots → total=4（create+3 edit），revision 1..4
# → 再 PUT 一次与上次相同内容 → total 仍 4（sha256 去重）
# → for i in $(seq 1 110); do PUT 随机注释行; done → GET list → total=100 且首项 revision 最大
# → POST /workflows/:id/snapshots/1/restore → GET /workflows/:id 的 yamlConfig == rev1 内容；
#   list 顶部出现 source=restore 新版本
# 执行链路：POST /workflows/:id/run → GET /executions/:N/snapshots → ≥1 条 source=run
#   → execution continue --file 改图 → 新版本 source=continue
#   → POST /executions/:N/snapshots/<rev>/restore → 200 + resetNodes 非空 + runtime_yaml 已更新
#   → 对 running 执行 restore → HTTP 409
```

### 9.2 CLI 分支

**动**：`internal/cli/snapshot.go`（新）、`internal/cli/schema.go`（追加 6 条目）、
`cmd/flowx-studio/main.go`（**仅一行** AddCommand）。
**不动**：`internal/service/**`、`internal/handler/**`、`web/**`、其它 cli 文件。
验收：

```bash
go build -o bin/flowx-studio cmd/flowx-studio/main.go
./bin/flowx-studio snapshot list --type workflow --id 1 --json      # §7.1 JSON 结构逐字段核对
./bin/flowx-studio snapshot get --type workflow --id 1 --revision 1 | head   # YAML 直出
./bin/flowx-studio snapshot diff --type workflow --id 1             # unidiff 直出
./bin/flowx-studio snapshot restore --type execution --id 98 --revision 3 --node B
./bin/flowx-studio snapshot list --type workflow --id 1 --schema    # 输出 JSON Schema
./bin/flowx-studio snapshot restore --type workflow --id 1 --revision 999   # 退出码 1 + stderr 404 message
```

（对一个运行中的 server 执行；字段与 §7 示例一致。）

### 9.3 UI 分支

**动**：仅 `web/src/**`（§8.1 表）。
**不动**：`internal/**`、`cmd/**`。
**完成动作**（AGENTS.md 硬性流程）：`cd web && npm run build` → `make build`（copy dist + go build）→
检查 `flowx-studio execution list --json` 无 running/pending 后 `server stop && server start` →
`curl -s :8080/ | grep -o 'index-[^"]*\.js'` 与 `web/dist` hash 一致 → 提醒强刷。

验收：

```bash
cd web && npx vitest run src/features/workflow-canvas/SnapshotHistoryPanel.test.tsx   # 面板单测全绿
cd web && npm run lint && npm run build
# 手工：make build + 重启 + 强刷 → 画布右侧出现「历史」tab（编辑态=workflow / 回放态=execution）
#   → 修改任一节点参数保存 → 历史 tab 出现新 edit 版本 → 点选看 diff → 恢复 → 画布回到旧参数、顶部新增 restore 版本
#   → 回放某次执行 → 历史 tab 显示该执行的 run/continue 版本 → 恢复 → 提示将重置的节点 → 确认后画布被重置节点回 pending
#   → 对运行中执行恢复 → 红色 toast（409 文案）
```

---

## 10. 风险与已知坑（实施者重点阅读）

1. **execution restore 依赖引擎 UpdateConfig 的"先重置后改图"时序**（§4.2 步骤 6→7 不可换）。
   受影响节点集算漏一个（如 Graph 行解析格式没覆盖 `stateDiagram-v2` 的全部边写法），
   UpdateConfig 会以 400 拒绝——失败安全但用户体验差。实施前先手写 20 行脚本对 engine
   （`go.work` 指向 `../flowx`）跑一遍 reset→UpdateConfig→Rerun 组合验证目标场景
   （改参/删节点/加节点各一），再动 service 层。
2. **去重依赖 StripRuntimeSections 的 marshal 确定性**：strip 用 `yaml.Unmarshal→map→删 runtime→Marshal`，
   gopkg.in/yaml.v3 对 map **按键排序**输出，确定性成立；但埋点实现必须统一走 `runtime.StripRuntimeSections`
   这一个函数（禁止各埋点自写 strip），否则 E1/E2 口径漂移 → 噪音版本。验收含"同内容连写 2 次只产生 1 版"。
3. workflow restore 走 validator：旧 YAML 若不满足当前校验（罕见但可能）会 400 —— 产品已接受
   （与手工粘贴同语义），UI/CLI 错误透传即可，**不要**绕过校验。
4. 乐观锁与防抖的叠加：画布 800ms 防抖 PUT 每次都会产生一个快照版本——**这是预期行为**
   （连续调参 = 连续版本，正是历史价值）；不要试图在前端再合并，否则失去"每次修改可回溯"的语义。
   若将来噪音过多，再加服务端时间窗合并（本期不做）。
