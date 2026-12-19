package model

import (
	"strings"
	"time"
)

// ParamSource 参数数据来源建议
// 指向推荐的上游节点包（nodeRef 为节点包名，非流水线中的节点实例 ID）及其输出字段，
// 供 workflow 编排者（人或 AI）在 workflow YAML 中完成实际接线。
type ParamSource struct {
	NodeRef     string `json:"nodeRef" db:"node_ref"`
	Output      string `json:"output" db:"output"`
	Description string `json:"description,omitempty" db:"description"`
}

// NodeParameter 节点参数定义
type NodeParameter struct {
	Name        string       `json:"name" db:"name"`
	Type        string       `json:"type" db:"type"`
	Description string       `json:"description" db:"description"`
	Required    bool         `json:"required" db:"required"`
	Default     interface{}  `json:"default,omitempty" db:"default"`
	Source      *ParamSource `json:"source,omitempty" db:"source"`
}

// NodeOutput 节点输出定义
type NodeOutput struct {
	Name        string `json:"name" db:"name"`
	Type        string `json:"type" db:"type"`
	Description string `json:"description" db:"description"`
}

// NodeDockerConfig Docker 配置
type NodeDockerConfig struct {
	Image   string `json:"image,omitempty" db:"image"`
	Workdir string `json:"workdir,omitempty" db:"workdir"`
}

// NodeMockConfig Mock 配置
type NodeMockConfig struct {
	Enabled bool   `json:"enabled" db:"enabled"`
	Entry   string `json:"entry,omitempty" db:"entry"`
	Code    string `json:"code,omitempty" db:"code"`
}

// NodeExtractConfig 输出提取配置
type NodeExtractConfig struct {
	Type          string            `json:"type" db:"type"`
	Patterns      map[string]string `json:"patterns,omitempty" db:"patterns"`
	MaxOutputSize int               `json:"maxOutputSize,omitempty" db:"max_output_size"`
}

// NodeExecutorConfig 节点包执行器能力声明。
// supportedTypes/preferredType 是可移植声明：节点包只声明支持的执行器类型与偏好，
// 不绑定用户环境中的具体执行器实例；workflow 可在 config.executor 中覆盖类型或实例。
// ref/type 是旧版固定声明，为兼容已有节点继续支持：ref 引用 Studio 注册实例，
// type+config 为内联匿名实例；两者都缺省时按 supportedTypes/preferredType、image、
// 全局默认执行器的顺序解析。
type NodeExecutorConfig struct {
	SupportedTypes []string `json:"supportedTypes,omitempty" db:"-"`
	PreferredType  string   `json:"preferredType,omitempty" db:"-"`
	// Bundled 声明节点代码/依赖已打进 image（镜像节点）：docker/k8s 执行时
	// 直接从镜像内 /opt/flowx-nodes/<name>/ 运行，不再从 Studio 拉取资产
	Bundled bool                   `json:"bundled,omitempty" db:"-"`
	Ref     string                 `json:"ref,omitempty" db:"ref"`
	Type    string                 `json:"type,omitempty" db:"type"`
	Config  map[string]interface{} `json:"config,omitempty" db:"config"`
}

// NodeUIConfig 节点自定义 UI 组件配置（module 模式）。
// Entry 指向节点包内预编译的单文件 JS bundle，画布节点通过
// GET /api/v1/nodes/:id/ui/<entry> 加载并以内嵌组件渲染。
type NodeUIConfig struct {
	Entry      string `json:"entry"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	Collapsed  *bool  `json:"collapsed,omitempty"`
	APIVersion int    `json:"apiVersion,omitempty"`
}

// NodePackage flowx.json 节点包配置
type NodePackage struct {
	Name         string             `json:"name"`
	DisplayName  string             `json:"displayName,omitempty"`
	Description  string             `json:"description,omitempty"`
	Version      string             `json:"version,omitempty"`
	Author       string             `json:"author,omitempty"`
	Tags         []string           `json:"tags,omitempty"`
	Icon         string             `json:"icon,omitempty"`
	Language     string             `json:"language"`
	Entry        string             `json:"entry"`
	Files        []string           `json:"files,omitempty"`
	Image        string             `json:"image,omitempty"`
	Executor     NodeExecutorConfig `json:"executor,omitempty"`
	Requirements []string           `json:"requirements,omitempty"`
	Parameters   []NodeParameter    `json:"parameters"`
	Env          map[string]string  `json:"env,omitempty"`
	Run          string             `json:"run,omitempty"`
	Outputs      []NodeOutput       `json:"outputs,omitempty"`
	Extract      *NodeExtractConfig `json:"extract,omitempty"`
	Mock         *NodeMockConfig    `json:"mock,omitempty"`
	UI           *NodeUIConfig      `json:"ui,omitempty"`
	Timeout      int                `json:"timeout,omitempty"`
}

// NodeFileAsset 节点文件资产索引：文件内容外置到 assets store（<data.dir>/assets/nodes/），
// DB 只存此索引。serving/运行时按需从磁盘读取，二进制安全且不占 JSON 存储。
type NodeFileAsset struct {
	SHA256      string `json:"sha256"`
	Size        int64  `json:"size"`
	ContentType string `json:"contentType,omitempty"`
	Kind        string `json:"kind"` // runtime | ui
}

// DeriveExecutor 从 PackageConfig 派生顶层 Executor 透出字段（API 只读）。
// 包未声明 executor（支持类型/偏好/ref/type/config 全空）时保持 nil，交由展开规则兜底。
func (n *Node) DeriveExecutor() {
	n.Executor = nil
	n.ExecutorCheck = nil
	if n.PackageConfig == nil {
		return
	}
	e := n.PackageConfig.Executor
	if len(e.SupportedTypes) == 0 && e.PreferredType == "" && !e.Bundled && e.Ref == "" && e.Type == "" && e.Config == nil {
		return
	}
	n.Executor = &e
	n.ExecutorCheck = n.checkExecutorContract()
}

// NodeExecutorCheck 执行器声明一致性（只读，API 透出供节点管理列表提示"能不能真跑 docker"）。
//
// 仓库侧 nodes/check-bundle.py 以 Dockerfile COPY 清单为准做发布前硬门槛；
// 这里只能基于节点包自身声明做**自洽**检查（不能撒谎说镜像里有）：
//   - 声明 docker 却没声明 image / 没声明 bundled ⇒ docker 执行必挂
//     （No such file 或跑到无名镜像上，exec 363 事故）
//   - preferredType 不在 supportedTypes 内 ⇒ 偏好永远不生效
//
// 声明自洽 ≠ 真在镜像里，两者结合才可信（见计划 §23.3/§24.6）。
type NodeExecutorCheck struct {
	Types     []string `json:"types"`               // 声明允许的执行器类型；始终非 nil，空集合序列化为 []
	Preferred string   `json:"preferred,omitempty"` // 偏好类型
	Image     string   `json:"image,omitempty"`     // 节点包声明的镜像
	Bundled   bool     `json:"bundled"`             // 是否声明代码已打进镜像
	DockerOK  bool     `json:"dockerOk"`            // docker 声明是否齐备（可供画布/编排快速判断）
	Issues    []string `json:"issues,omitempty"`    // 不一致项（人类可读）
}

// checkExecutorContract 计算执行器声明一致性；未声明执行器时返回 nil。
func (n *Node) checkExecutorContract() *NodeExecutorCheck {
	pkg := n.PackageConfig
	if pkg == nil {
		return nil
	}
	// JSON 契约是 string[]：没有 supportedTypes 时必须是 []，不能是 null，
	// 否则前端对 executorCheck.types 调用 .map() 会崩溃。
	types := append([]string{}, pkg.Executor.SupportedTypes...)
	if len(types) == 0 && pkg.Executor.Type != "" {
		// 旧版 executor.type：等价于只允许该类型
		types = []string{pkg.Executor.Type}
	}
	image := pkg.Image
	if image == "" {
		image = n.Image
	}
	if len(types) == 0 && image == "" && !pkg.Executor.Bundled {
		return nil
	}

	check := &NodeExecutorCheck{
		Types:     types,
		Preferred: pkg.Executor.PreferredType,
		Image:     image,
		Bundled:   pkg.Executor.Bundled,
	}
	hasDocker := false
	for _, t := range types {
		if t == "docker" || t == "k8s" {
			hasDocker = true
		}
	}
	if hasDocker {
		switch {
		case image == "" && !pkg.Executor.Bundled:
			check.Issues = append(check.Issues,
				"声明支持 docker 但既未声明 image 也未声明 executor.bundled：docker 执行会挂（镜像内没有该节点）")
		case image == "":
			check.Issues = append(check.Issues,
				"声明支持 docker 但未声明 image：会跑到无名镜像上")
		case !pkg.Executor.Bundled:
			check.Issues = append(check.Issues,
				"声明支持 docker 但未声明 executor.bundled：镜像内可能没有该节点（请确认已进镜像 COPY 清单）")
		default:
			check.DockerOK = true
		}
	} else if pkg.Executor.Bundled {
		check.Issues = append(check.Issues,
			"声明 executor.bundled 但 supportedTypes 不含 docker：声明互相矛盾")
	}
	if pkg.Executor.PreferredType != "" {
		found := false
		for _, t := range types {
			if t == pkg.Executor.PreferredType {
				found = true
			}
		}
		if !found {
			check.Issues = append(check.Issues,
				"preferredType "+pkg.Executor.PreferredType+" 不在 supportedTypes "+strings.Join(types, ",")+" 内：偏好不会生效")
		}
	}
	return check
}

// Node 节点定义
type Node struct {
	ID          int64  `json:"id" db:"id"`
	Name        string `json:"name" db:"name"`
	DisplayName string `json:"displayName,omitempty" db:"display_name"`
	Description string `json:"description,omitempty" db:"description"`
	Version     string `json:"version,omitempty" db:"version"`
	Author      string `json:"author,omitempty" db:"author"`
	Icon        string `json:"icon,omitempty" db:"icon"`
	NodeType    string `json:"nodeType" db:"node_type"` // code | image

	// 代码节点字段
	Language     string   `json:"language,omitempty" db:"language"`
	Code         string   `json:"code,omitempty" db:"code"`
	Entry        string   `json:"entry,omitempty" db:"entry"`
	Requirements []string `json:"requirements,omitempty" db:"requirements"`

	// 镜像节点字段
	Image string `json:"image,omitempty" db:"image"`

	// 通用配置
	Parameters   []NodeParameter   `json:"parameters" db:"parameters"`
	Outputs      []NodeOutput      `json:"outputs,omitempty" db:"outputs"`
	DockerConfig *NodeDockerConfig `json:"docker,omitempty" db:"docker_config"`
	MockConfig   *NodeMockConfig   `json:"mock,omitempty" db:"mock_config"`

	// 节点文件资产索引（path -> 元信息），内容存于 assets store（<data.dir>/assets/nodes/）
	FileAssets map[string]NodeFileAsset `json:"fileAssets,omitempty" db:"file_assets"`

	// 资产目录绝对路径（运行时由 PrepareAssets 填充，不入库、不出 API）
	AssetDir string `json:"-" db:"-"`

	// 完整的 flowx.json 包配置（运行时展开使用）
	PackageConfig *NodePackage `json:"-" db:"package_config"`

	// 节点包声明的执行器能力/偏好（来自 PackageConfig.Executor，API 只读透出）。
	// 编排时据此判断节点支持的执行器类型与默认偏好；workflow 可通过 config.executor 覆盖。
	Executor *NodeExecutorConfig `json:"executor,omitempty" db:"-"`
	// ExecutorCheck 执行器声明的自洽性检查结果（只读，节点管理列表提示用）。
	ExecutorCheck *NodeExecutorCheck `json:"executorCheck,omitempty" db:"-"`
	// Package 是 PackageConfig 的 API 只读副本（节点详情展示 flowx.json 用）。
	// 用独立字段而非直接序列化 PackageConfig，是为了保持包配置无法通过
	// Create/Update API 写入（防止绕过导入校验）。
	Package *NodePackage `json:"package,omitempty" db:"-"`

	// 节点自定义 UI 组件配置（来自 PackageConfig.UI，API 返回用）
	UI *NodeUIConfig `json:"ui,omitempty" db:"-"`

	// 来源信息
	SourceType string `json:"sourceType,omitempty" db:"source_type"` // git | manual
	SourceURL  string `json:"sourceURL,omitempty" db:"source_url"`
	SourcePath string `json:"sourcePath,omitempty" db:"source_path"`

	Tags      []string  `json:"tags,omitempty" db:"tags"`
	CreatedAt time.Time `json:"createdAt" db:"created_at"`
	UpdatedAt time.Time `json:"updatedAt" db:"updated_at"`
}

// Workflow 工作流
type Workflow struct {
	ID          int64     `json:"id" db:"id"`
	Name        string    `json:"name" db:"name"`
	Description string    `json:"description,omitempty" db:"description"`
	Intent      string    `json:"intent,omitempty" db:"intent"`
	YAMLConfig  string    `json:"yamlConfig" db:"yaml_config"`
	Status      string    `json:"status" db:"status"` // draft | active | archived
	CreatedAt   time.Time `json:"createdAt" db:"created_at"`
	UpdatedAt   time.Time `json:"updatedAt" db:"updated_at"`
	// Revision 内容版本号（乐观锁）：服务端按可变字段（name/description/intent/
	// yamlConfig/status）内容算哈希，随 GET 响应下发；客户端 PUT 时用
	// baseRevision 回传其编辑所基于的版本，不一致说明期间被他端改过 → 409。
	Revision     string `json:"revision,omitempty" db:"-"`
	BaseRevision string `json:"baseRevision,omitempty" db:"-"`
	// 置顶标记：pinned=1 排在列表最前；PinnedAt 用于同置顶内倒序（后置顶的在前）。
	// 不参与乐观锁哈希（ComputeRevision 只看 name/description/intent/yamlConfig/status），
	// 置顶/取消置顶不视为内容变更。
	Pinned   bool       `json:"pinned" db:"pinned"`
	PinnedAt *time.Time `json:"pinnedAt,omitempty" db:"pinned_at"`
}

// WorkflowStats 工作流执行统计（按 executions 表聚合）
// Running 口径：running | pending | paused（正在执行中，含排队与暂停）
// Cancelled 单独计数，不计入 Total 之外的成败分类
type WorkflowStats struct {
	Total     int `json:"total" db:"total"`
	Running   int `json:"running" db:"running"`
	Success   int `json:"success" db:"success"`
	Failed    int `json:"failed" db:"failed"`
	Cancelled int `json:"cancelled" db:"cancelled"`
}

// WorkflowListItem 工作流列表项：工作流本体 + 执行统计。
// 统计为列表接口附带字段（不落库），详情接口仍返回纯 Workflow。
type WorkflowListItem struct {
	Workflow
	Stats *WorkflowStats `json:"stats,omitempty"`
}

// WorkflowNode 工作流节点关联
type WorkflowNode struct {
	ID            int64                  `json:"id" db:"id"`
	WorkflowID    int64                  `json:"workflowId" db:"workflow_id"`
	NodeID        int64                  `json:"nodeId" db:"node_id"`
	NodeName      string                 `json:"nodeName" db:"node_name"`
	SortOrder     int                    `json:"sortOrder" db:"sort_order"`
	ParamOverride map[string]interface{} `json:"paramOverride,omitempty" db:"param_override"`
	Condition     string                 `json:"condition,omitempty" db:"condition"`
	IsEnabled     bool                   `json:"isEnabled" db:"is_enabled"`
}

// Execution 执行记录
type Execution struct {
	ID           int64      `json:"id" db:"id"`
	WorkflowID   int64      `json:"workflowId" db:"workflow_id"`
	Status       string     `json:"status" db:"status"`   // pending | running | paused | success | failed | cancelled
	Trigger      string     `json:"trigger" db:"trigger"` // manual | schedule | api
	StartedAt    *time.Time `json:"startedAt,omitempty" db:"started_at"`
	CompletedAt  *time.Time `json:"completedAt,omitempty" db:"completed_at"`
	DurationMs   *int       `json:"durationMs,omitempty" db:"duration_ms"`
	Result       *string    `json:"result,omitempty" db:"result"`
	ErrorMessage *string    `json:"errorMessage,omitempty" db:"error_message"`
	ErrorNodeID  *string    `json:"errorNodeId,omitempty" db:"error_node_id"`
	MetadataJSON *string    `json:"metadata,omitempty" db:"metadata_json"`
	RuntimeYAML  *string    `json:"-" db:"runtime_yaml"` // 运行时快照（仅供续跑恢复，不随 API 返回）
	CreatedAt    time.Time  `json:"createdAt" db:"created_at"`
}

// ExecutionNode 执行节点状态
type ExecutionNode struct {
	ID          int64      `json:"id" db:"id"`
	ExecutionID int64      `json:"executionId" db:"execution_id"`
	NodeID      string     `json:"nodeId" db:"node_id"`
	NodeName    string     `json:"nodeName,omitempty" db:"node_name"`
	Status      string     `json:"status" db:"status"` // pending | running | success | failed | skipped
	StartedAt   *time.Time `json:"startedAt,omitempty" db:"started_at"`
	CompletedAt *time.Time `json:"completedAt,omitempty" db:"completed_at"`
	DurationMs  *int       `json:"durationMs,omitempty" db:"duration_ms"`
	Output      *string    `json:"output,omitempty" db:"output"`
	Error       *string    `json:"error,omitempty" db:"error"`
}

// ExecutionLog 执行日志
type ExecutionLog struct {
	ID          int64     `json:"id" db:"id"`
	ExecutionID int64     `json:"executionId" db:"execution_id"`
	NodeID      *string   `json:"nodeId,omitempty" db:"node_id"`
	NodeName    *string   `json:"nodeName,omitempty" db:"node_name"`
	StepName    *string   `json:"stepName,omitempty" db:"step_name"`
	Level       string    `json:"level" db:"level"` // debug | info | warn | error | fatal
	Message     string    `json:"message" db:"message"`
	Output      *string   `json:"output,omitempty" db:"output"`
	Timestamp   time.Time `json:"timestamp" db:"timestamp"`
}

// AuditLog 审计日志
type AuditLog struct {
	ID           int64     `json:"id" db:"id"`
	Action       string    `json:"action" db:"action"`
	ResourceType string    `json:"resourceType" db:"resource_type"`
	ResourceID   string    `json:"resourceId,omitempty" db:"resource_id"`
	Detail       string    `json:"detail,omitempty" db:"detail"`
	CreatedAt    time.Time `json:"createdAt" db:"created_at"`
}

// SystemConfig 系统配置
type SystemConfig struct {
	Key         string    `json:"key" db:"key"`
	Value       string    `json:"value" db:"value"`
	Description string    `json:"description,omitempty" db:"description"`
	UpdatedAt   time.Time `json:"updatedAt" db:"updated_at"`
}

// Executor 执行器实例（命名配置；local 单例，docker 可多实例）
type Executor struct {
	ID          int64                  `json:"id" db:"id"`
	Name        string                 `json:"name" db:"name"`
	Type        string                 `json:"type" db:"type"` // local | docker
	Description string                 `json:"description,omitempty" db:"description"`
	Config      map[string]interface{} `json:"config" db:"-"`
	ConfigJSON  string                 `json:"-" db:"config"`
	IsDefault   bool                   `json:"isDefault" db:"is_default"`
	Disabled    bool                   `json:"disabled" db:"disabled"` // 禁用后不参与类型解析；按名引用报错
	CreatedAt   time.Time              `json:"createdAt" db:"created_at"`
	UpdatedAt   time.Time              `json:"updatedAt" db:"updated_at"`
}

// WorkflowYAMLSnapshot YAML 快照（workflow 模板 / execution 运行时快照通用）。
// append-only 版本链：撤回 = 追加一条 source=restore 的新版本，不物理回滚。
type WorkflowYAMLSnapshot struct {
	ID          int64     `json:"id" db:"id"`
	ObjectType  string    `json:"objectType" db:"object_type"` // workflow | execution
	ObjectID    int64     `json:"objectId" db:"object_id"`
	Revision    int64     `json:"revision" db:"revision"`
	YAMLContent string    `json:"-" db:"yaml_content"` // 列表接口不返回（大字段），详情接口经独立字段透出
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

// PaginatedResponse 分页响应
type PaginatedResponse struct {
	Items    interface{} `json:"items"`
	Total    int         `json:"total"`
	Page     int         `json:"page"`
	PageSize int         `json:"pageSize"`
}

// APIResponse 统一 API 响应
type APIResponse struct {
	Code    int         `json:"code"`
	Data    interface{} `json:"data,omitempty"`
	Message string      `json:"message,omitempty"`
}
