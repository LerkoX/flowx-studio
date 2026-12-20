package runtime

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx/core"
	"gopkg.in/yaml.v3"
)

// ExpandNodeToConfig 将 model.Node 展开为 flowx 核心的 NodeConfig
// paramBindings 为 workflow YAML 中 config.params 提供的参数绑定（接线）：
// 值可以是常量，也可以是引用 workflow 级 Param / 上游节点输出的模板
// （如 {{ Param.project_dir }}/backend、{{ GetWeather.city }}）。
// 绑定与节点包 env 模板原样写入物化节点的 params/env，由 dag 运行时统一渲染。
func ExpandNodeToConfig(node *model.Node, paramBindings ...map[string]string) (*core.NodeConfig, error) {
	return expandNodeWithExecutorType(node, "", paramBindings...)
}

// expandNodeWithExecutorType 同 ExpandNodeToConfig，但允许调用方覆盖执行器类型。
// 覆盖值来自执行器实例解析（executor.ref / 默认执行器），影响资产引导路径的选择
// （local → cp 物化；docker/k8s → 镜像节点直接运行镜像内代码）。空字符串表示按节点包自身声明推断。
func expandNodeWithExecutorType(node *model.Node, executorTypeOverride string, paramBindings ...map[string]string) (*core.NodeConfig, error) {
	return expandNodeWithDialect(node, executorTypeOverride, dialectBash, paramBindings...)
}

// expandNodeWithDialect 同 expandNodeWithExecutorType，但显式指定物化脚本方言。
//
// 方言由调用方决定（ExpandWorkflowConfig 拿得到解析后的执行器配置，能判断
// local + Windows 是否该用 PowerShell）；这里默认 bash，保持既有调用方行为。
func expandNodeWithDialect(node *model.Node, executorTypeOverride string, dialect scriptDialect, paramBindings ...map[string]string) (*core.NodeConfig, error) {
	pkg := node.PackageConfig
	if pkg == nil {
		pkg = &model.NodePackage{
			Language:   node.Language,
			Entry:      node.Entry,
			Image:      node.Image,
			Parameters: node.Parameters,
			Outputs:    node.Outputs,
		}
	}

	var bindings map[string]string
	if len(paramBindings) > 0 {
		bindings = paramBindings[0]
	}
	if err := validateBindings(pkg, bindings); err != nil {
		return nil, err
	}

	executorType := executorTypeOverride
	if executorType == "" {
		executorType = pkg.Executor.Type
		if executorType == "" {
			if pkg.Image != "" {
				executorType = "docker"
			} else {
				executorType = "local"
			}
		}
	}

	executorName := node.Name + "-executor"

	var runScript strings.Builder
	m := newMaterializer(dialect, &runScript, nodeWorkRoot(node))

	// 环境变量不再拼接 export 行进脚本：模板原样写入物化节点的 env，
	// 由 dag 在节点作用域（params 绑定优先）渲染后，经执行器以真实进程
	// 环境变量注入——不经 shell 解析，值中的引号/换行/特殊字符天然安全
	envMap := buildEnvMap(node, pkg)

	// 资产引导三条路径：
	//  1. local 执行器 + 资产库：cp 物化（脚本体积恒定，二进制安全）
	//  2. docker/k8s + 镜像节点（executor.bundled）：代码/依赖已打进 image，
	//     直接 cd 到镜像内节点目录运行，不从 Studio 拉取任何文件
	//  3. legacy 节点：heredoc 内联（跳过 ui/ 文件）
	hasAssets := len(node.FileAssets) > 0
	cpBacked := node.AssetDir != "" && hasAssets &&
		(executorType == "" || executorType == "local")
	imageBundled := pkg.Executor.Bundled &&
		(executorType == "docker" || executorType == "k8s")
	// 容器执行器拿不到宿主机文件系统：带 runtime 资产的非镜像节点无法物化，
	// 直接报错（资产 HTTP 拉取通道已移除，docker 节点必须打进镜像）
	if !imageBundled && (executorType == "docker" || executorType == "k8s") && hasRuntimeAssets(node, pkg) {
		return nil, fmt.Errorf("node %s has runtime asset files but is not a bundled image node; "+
			"set executor.bundled=true with an image containing the node code, or use a local executor", node.Name)
	}
	switch {
	case cpBacked:
		// 独立工作目录：每次执行创建临时目录，跑完自动清理，
		// 不再往执行器（server 进程）的 cwd 里散落文件
		m.workspace()
		m.assetsDir(node.AssetDir)
		writeAssetFiles(m, node, pkg)
	case imageBundled:
		// 镜像节点：代码已在镜像内固定目录，直接以该目录为 cwd 运行
		m.bundledDir(BundledNodeDir(node.Name))
	default:
		// 无资产库内容：仅 heredoc 写入入口代码（纯内联节点）。
		// 带 runtime 资产的 docker/k8s 非镜像节点已在上方报错。
		m.workspace()
		m.writeEntry(pkg.Entry, node.Code)
	}

	// 执行命令（run 模板原样保留 {{ Param.x }} 引用，dag 运行时统一渲染）
	if pkg.Run == "" && defaultRunCommand(node.Language, node.Entry) == "" {
		return nil, fmt.Errorf("cannot determine run command for node %s", node.Name)
	}
	m.runCommand(node.Language, pkg.Entry, pkg.Run)
	m.finish()

	nodeConfig := map[string]interface{}{
		// 物化节点记录完整引用 name@version：快照是执行实例的事实来源，
		// 精确版本保证回放展示与续跑比对可还原到具体节点版本
		"nodeRef": model.FormatNodeRef(node.Name, node.Version),
	}
	if len(bindings) > 0 {
		// 保留原始参数绑定（常量或 {{ 上游.输出 }} 模板原样）：快照导出后
		// 供前端回放态展示节点参数；dag 渲染本节点模板时以此作为节点级
		// 参数作用域（优先于 workflow 级 Param），运行时统一求值
		nodeConfig["params"] = bindings
	}
	if len(envMap) > 0 {
		// 节点包 env 模板原样下发，dag 渲染后经执行器真实注入（见上）
		nodeConfig["env"] = envMap
	}

	nodeCfg := &core.NodeConfig{
		Name:     node.DisplayName,
		Executor: executorName,
		Image:    pkg.Image,
		Steps: []core.Step{
			{
				Name: "run",
				Run:  runScript.String(),
			},
		},
		Config: nodeConfig,
	}

	if pkg.Extract != nil {
		nodeCfg.Extract = &core.ExtractConfig{
			Type:          pkg.Extract.Type,
			Patterns:      pkg.Extract.Patterns,
			MaxOutputSize: pkg.Extract.MaxOutputSize,
		}
	} else {
		nodeCfg.Extract = &core.ExtractConfig{Type: "codec-block"}
	}

	return nodeCfg, nil
}

// ExecutorResolver 解析执行器实例：ref 非空时按名称查找注册的执行器；
// ref 为空且 useDefault 为 true 时返回全局默认执行器。
// 由 ExecutorService 实现，供展开器把节点绑定到命名执行器实例。
type ExecutorResolver func(ref string, useDefault bool) (*model.Executor, error)

// ExecutorTypeResolver 按类型选择注册执行器实例（docker 可多实例）；
// 没有该类型实例时返回 nil。由 ExecutorService 实现。
type ExecutorTypeResolver func(execType string) (*model.Executor, error)

// 执行器解析来源（ExecutorResolution.Source）。用于画布徽章 tooltip 与"为什么变了"
// 的排查：同一个节点换环境后可能因注册表不同而落到不同分支。
const (
	ExecutorSourceWorkflowExplicit = "workflow-explicit"  // workflow YAML config.executor 显式选择
	ExecutorSourcePackageRef       = "package-ref"        // 节点包 executor.ref 引用注册实例
	ExecutorSourcePackageInline    = "package-inline"     // 节点包 executor.type 内联匿名实例
	ExecutorSourcePackagePreferred = "package-preferred"  // supportedTypes/preferredType 命中偏好
	ExecutorSourcePackageDegraded  = "package-degraded"   // 偏好类型不可用，按声明顺序降级
	ExecutorSourceDockerDefault    = "docker-default"     // 未声明但有镜像 → 归 docker
	ExecutorSourceGlobalDefault    = "global-default"     // 未声明且无镜像 → 全局默认执行器
	ExecutorSourceFallback         = "anonymous-fallback" // 无注册表等兜底路径
	ExecutorSourceSnapshot         = "snapshot"           // 执行快照已物化的 executor（回放态）
)

// ExecutorResolution 单节点执行器解析结果。
type ExecutorResolution struct {
	Name    string // 执行器条目名（workflow Executors 里的 key）
	Type    string // local / docker / ...
	Source  string // 解析来源，见 ExecutorSource*
	Warning string // 需要提醒用户的情况（降级/匿名实例等），空表示无
}

// ExecutorResolutionObserver 在展开过程中回调每个 nodeRef 节点的执行器解析结果。
// 供只读查询（画布徽章）收集"这个节点最终跑在哪"，不影响展开结果本身。
type ExecutorResolutionObserver func(nodeName string, res ExecutorResolution)

// ExpandWorkflowConfig 展开工作流 YAML 中的 nodeRef 引用。
// 保持旧签名供测试/兼容场景使用；需要按类型选择注册执行器时使用
// ExpandWorkflowConfigWithTypeResolver。
func ExpandWorkflowConfig(configYAML string, lookup func(name string) (*model.Node, error), resolvers ...ExecutorResolver) (string, error) {
	var resolve ExecutorResolver
	if len(resolvers) > 0 {
		resolve = resolvers[0]
	}
	return expandWorkflowConfig(configYAML, lookup, resolve, nil, nil)
}

// ExpandWorkflowConfigWithTypeResolver 展开 nodeRef，并支持 workflow 对每个节点
// 通过 config.executor 选择执行器类型或具体执行器实例。
func ExpandWorkflowConfigWithTypeResolver(configYAML string, lookup func(name string) (*model.Node, error), resolve ExecutorResolver, resolveType ExecutorTypeResolver) (string, error) {
	return expandWorkflowConfig(configYAML, lookup, resolve, resolveType, nil)
}

// ExpandWorkflowConfigWithExecutorObserver 同 ExpandWorkflowConfigWithTypeResolver，
// 额外通过 observer 回传每个节点的执行器解析结果（含来源与提示），供只读展示使用。
func ExpandWorkflowConfigWithExecutorObserver(configYAML string, lookup func(name string) (*model.Node, error), resolve ExecutorResolver, resolveType ExecutorTypeResolver, observer ExecutorResolutionObserver) (string, error) {
	return expandWorkflowConfig(configYAML, lookup, resolve, resolveType, observer)
}

// expandWorkflowConfig 展开工作流 YAML 中的 nodeRef 引用
//
// 执行器解析优先级（对每个 nodeRef 节点）：
//  1. workflow YAML 的 config.executor 显式选择（type 或 ref，需被节点 supportedTypes 允许）
//  2. flowx.json 旧版 executor.ref → 引用注册的执行器实例（多节点共享同一 Executors 条目）
//  3. flowx.json 旧版 executor.type (+config) → 内联匿名实例（合成 <node名>-executor）
//  4. flowx.json supportedTypes/preferredType → 按偏好选择可用类型，不可用时按声明顺序降级
//  5. 均未声明 → 有 image 归为 docker（默认执行器是 docker 时复用其实例，否则匿名 docker）；
//     无 image 使用全局默认执行器
//
// resolvers 缺省时回退到旧行为（匿名实例合成），便于不挂执行器注册表的场景（测试等）。
func expandWorkflowConfig(configYAML string, lookup func(name string) (*model.Node, error), resolve ExecutorResolver, resolveType ExecutorTypeResolver, observer ExecutorResolutionObserver) (string, error) {

	var cfg core.WorkflowConfig
	if err := yaml.Unmarshal([]byte(configYAML), &cfg); err != nil {
		return "", fmt.Errorf("failed to parse workflow yaml: %w", err)
	}

	executors := cfg.Executors
	if executors == nil {
		executors = make(map[string]core.ExecutorConfig)
	}

	for nodeName, nodeCfg := range cfg.Nodes {
		ref := ""
		if nodeCfg.Config != nil {
			if v, ok := nodeCfg.Config["nodeRef"].(string); ok {
				ref = v
			} else if raw, exists := nodeCfg.Config["nodeRef"]; exists && raw != nil {
				// 非 string 的 config.nodeRef 同样无法识别，静默跳过的后果与
				// 顶层 nodeRef 相同（节点空跑却报 success），直接报错
				return "", fmt.Errorf("node %q: config.nodeRef must be a string, got %T", nodeName, raw)
			}
		}
		if ref == "" {
			// 内联节点 / 已物化节点（自带 steps）：保持原样跳过重展开。
			// 除此之外的「无 nodeRef 且无 steps」节点展开后就是空壳 —— dag 对空
			// steps 直接返回 success（不执行、无日志、无输出，102 节点 525ms
			// 假成功事故），必须在此明确报错而非静默跳过。
			if len(nodeCfg.Steps) > 0 {
				continue
			}
			return "", missingNodeRefError(configYAML, nodeName)
		}
		// 引用格式前置校验（name 或 name@version），格式错误直接报清晰错误
		if _, _, err := model.ParseNodeRef(ref); err != nil {
			return "", err
		}
		// 已物化节点（带 steps，如执行快照中的历史节点）保持原样、跳过重展开：
		// 展开结果依赖执行器注册表/节点包版本等可变状态，重展开会改写
		// executor/steps 字段，导致与快照比对失败（Executors 不可变/已执行节点不可改）
		if len(nodeCfg.Steps) > 0 {
			continue
		}

		node, err := lookup(ref)
		if err != nil {
			return "", fmt.Errorf("failed to lookup node %s: %w", ref, err)
		}
		if node == nil {
			return "", fmt.Errorf("node %s not found", ref)
		}

		bindings, err := parseParamBindings(nodeName, nodeCfg.Config)
		if err != nil {
			return "", err
		}
		selection, err := parseExecutorSelection(nodeName, nodeCfg.Config)
		if err != nil {
			return "", err
		}

		// 解析执行器：workflow 显式选择 → ref → 内联 → 偏好/降级 → 默认/docker
		resolution, err := resolveNodeExecutor(node, executors, resolve, resolveType, selection)
		if err != nil {
			return "", fmt.Errorf("failed to expand node %s: %w", ref, err)
		}
		execName, execType := resolution.Name, resolution.Type
		if observer != nil {
			observer(nodeName, resolution)
		}

		// 物化脚本方言：脚本必须匹配真正解释它的 shell ——
		// local 且执行器用 pwsh/powershell → PowerShell；docker/k8s 容器内恒为 bash。
		dialect := pickScriptDialect(execType, executorShell(executors, execName))
		expanded, err := expandNodeWithDialect(node, execType, dialect, bindings)
		if err != nil {
			return "", fmt.Errorf("failed to expand node %s: %w", ref, err)
		}

		expanded.Executor = execName
		// YAML 里显式写的 `name`（画布节点标题）优先：展开器的默认值只是
		// 节点包 displayName，会让一张图里多个同包节点全叫「Vibe Coding (pi)」。
		// 空名保持展开默认值（编写时没写标题就沿用节点包名）。
		if title := strings.TrimSpace(nodeCfg.Name); title != "" {
			expanded.Name = title
		}
		cfg.Nodes[nodeName] = *expanded
	}

	cfg.Executors = executors

	out, err := yaml.Marshal(cfg)
	if err != nil {
		return "", fmt.Errorf("failed to marshal workflow yaml: %w", err)
	}

	return string(out), nil
}

// missingNodeRefError 构造「节点缺 config.nodeRef」的明确错误。
// core.NodeConfig 没有顶层 nodeRef 字段，顶层笔误会被 yaml 解码静默丢弃，
// 因此这里重解析原始 YAML 检测顶层 nodeRef：命中时给出迁移指引
// （不做自动纠正——静默改写用户 YAML 更糟，由用户按指引手工修复）。
func missingNodeRefError(configYAML, nodeName string) error {
	base := fmt.Sprintf("node %q: missing config.nodeRef（nodeRef 必须写在 config 下，而不是节点顶层）", nodeName)
	var raw struct {
		Nodes map[string]map[string]interface{} `yaml:"Nodes"`
	}
	if err := yaml.Unmarshal([]byte(configYAML), &raw); err == nil {
		if node, ok := raw.Nodes[nodeName]; ok {
			for k, v := range node {
				if k != "config" && v != nil && strings.EqualFold(k, "nodeRef") {
					return fmt.Errorf("%s：检测到顶层 %s: %v，请移动到 config 下（config:\n      nodeRef: %v）", base, k, v, v)
				}
			}
		}
	}
	return fmt.Errorf("%s；节点必须提供 config.nodeRef（节点包引用）或内联 steps", base)
}

// synthesizedExecutorName 为「注册实例 + 节点镜像」合成**确定性**的条目名：
// `<实例名>+<镜像最后一段>`（如 docker-remote-211+nodes-v1.6.0）。
//
// 之前用 `node.Name + "-executor"`：名字取决于 Go map 遍历顺序 —— 同一条流水线
// 两次展开会得到不同条目名（实测同一工作流先得 clip-text-encode-executor、
// 后得 empty-latent-executor），画布展示、快照对比、续跑校验都会无意义抖动。
// 该条目语义上是「某个 docker 实例跑某个镜像」，与哪个节点先被处理无关。
func synthesizedExecutorName(instName string, cfg map[string]interface{}) string {
	tag := ""
	if img := configImage(cfg); img != "" {
		last := img
		if i := strings.LastIndex(img, "/"); i >= 0 {
			last = img[i+1:]
		}
		tag = sanitizeNamePart(last)
	}
	base := sanitizeNamePart(instName)
	if base == "" {
		base = "executor"
	}
	if tag == "" {
		return base + "+image"
	}
	return base + "+" + tag
}

// sanitizeNamePart 保留字母/数字/._-，其余替换为空字符串外的 '-'，并限长
func sanitizeNamePart(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
		if b.Len() >= 48 {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

// shortConfigHash 配置的短确定性哈希（归一化后的 key 顺序稳定）
func shortConfigHash(cfg map[string]interface{}) string {
	sum := sha1.Sum([]byte(fmt.Sprintf("%v", normalizeConfigMap(cfg))))
	return hex.EncodeToString(sum[:])[:6]
}

// resolveNodeExecutor 为 nodeRef 节点解析执行器，返回解析结果（含名称/类型/来源）。
// 命名实例会就地写入 executors map（多节点共享同一条目）；匿名实例合成 <node名>-executor。
//
// 镜像注入：节点声明的 image 会写入其 docker/k8s 执行器条目的 Config["image"]
// （flowx core 执行器按名单例，镜像不同即不同容器）。优先级：节点 image > 条目 config.image。
// 共享条目（ref 实例 / 默认实例）在镜像不一致时复制出节点专属条目，避免不同镜像的
// 节点互相覆盖同一共享容器。
func resolveNodeExecutor(node *model.Node, executors map[string]core.ExecutorConfig, resolve ExecutorResolver, resolveType ExecutorTypeResolver, selection *nodeExecutorSelection) (ExecutorResolution, error) {
	pkg := node.PackageConfig
	if pkg == nil {
		pkg = &model.NodePackage{Image: node.Image}
	}
	image := nodeImage(pkg, node)

	// 0. workflow YAML 显式选择：config.executor 可为 "local"/"docker"、实例名，
	// 或 {type: docker, ref: docker-gpu}。选择类型必须被节点 supportedTypes 允许。
	if selection != nil {
		if selection.Ref != "" {
			if resolve == nil {
				return ExecutorResolution{}, fmt.Errorf("workflow selects executor %q but no executor registry is available", selection.Ref)
			}
			inst, err := resolve(selection.Ref, false)
			if err != nil {
				return ExecutorResolution{}, err
			}
			if selection.Type != "" && inst.Type != selection.Type {
				return ExecutorResolution{}, fmt.Errorf("workflow selects executor %q of type %q, want %q", selection.Ref, inst.Type, selection.Type)
			}
			if err := ensureExecutorTypeAllowed(node.Name, pkg, inst.Type); err != nil {
				return ExecutorResolution{}, err
			}
			return ExecutorResolution{
				Name:   addRegisteredExecutor(node, image, inst, executors),
				Type:   inst.Type,
				Source: ExecutorSourceWorkflowExplicit,
			}, nil
		}
		if selection.Type != "" {
			if err := ensureExecutorTypeAllowed(node.Name, pkg, selection.Type); err != nil {
				return ExecutorResolution{}, err
			}
			if resolveType != nil {
				inst, err := resolveType(selection.Type)
				if err != nil {
					return ExecutorResolution{}, err
				}
				if inst != nil {
					return ExecutorResolution{
						Name:   addRegisteredExecutor(node, image, inst, executors),
						Type:   inst.Type,
						Source: ExecutorSourceWorkflowExplicit,
					}, nil
				}
			}
			return ExecutorResolution{
				Name:    addAnonymousExecutor(node, selection.Type, image, pkg.Executor.Config, executors),
				Type:    selection.Type,
				Source:  ExecutorSourceWorkflowExplicit,
				Warning: "workflow 指定了执行器类型 " + selection.Type + "，但没有该类型的注册实例，已合成匿名实例",
			}, nil
		}
	}

	// 1. 旧版 executor.ref：引用注册的执行器实例
	if pkg.Executor.Ref != "" {
		if resolve == nil {
			return ExecutorResolution{}, fmt.Errorf("node declares executor.ref %q but no executor registry is available", pkg.Executor.Ref)
		}
		inst, err := resolve(pkg.Executor.Ref, false)
		if err != nil {
			return ExecutorResolution{}, err
		}
		return ExecutorResolution{
			Name:   addRegisteredExecutor(node, image, inst, executors),
			Type:   inst.Type,
			Source: ExecutorSourcePackageRef,
		}, nil
	}

	// 2. 旧版 executor.type (+config)：内联匿名实例（条目本来即节点专属，直接注入镜像）
	if pkg.Executor.Type != "" {
		return ExecutorResolution{
			Name:   addAnonymousExecutor(node, pkg.Executor.Type, image, pkg.Executor.Config, executors),
			Type:   pkg.Executor.Type,
			Source: ExecutorSourcePackageInline,
		}, nil
	}

	// 3. portable 声明：supportedTypes + preferredType。优先 preferred；该类型没有
	// 注册实例时按 supportedTypes 声明顺序降级到其他类型。所有类型都没有实例时，
	// 使用偏好类型合成匿名执行器（docker 会注入节点 image/config）。
	if candidates := portableExecutorCandidates(pkg); len(candidates) > 0 {
		preferred := candidates[0]
		if resolveType != nil {
			for _, execType := range candidates {
				inst, err := resolveType(execType)
				if err != nil {
					return ExecutorResolution{}, err
				}
				if inst == nil {
					continue
				}
				resolution := ExecutorResolution{
					Name:   addRegisteredExecutor(node, image, inst, executors),
					Type:   inst.Type,
					Source: ExecutorSourcePackagePreferred,
				}
				// 降级：偏好类型不可用，按声明顺序落到其他类型（运行结果可能与预期不同）
				if !strings.EqualFold(execType, preferred) {
					resolution.Source = ExecutorSourcePackageDegraded
					resolution.Warning = "节点偏好 " + preferred + "，但该类型没有可用实例，已降级为 " + execType
				}
				return resolution, nil
			}
		}
		return ExecutorResolution{
			Name:    addAnonymousExecutor(node, preferred, image, pkg.Executor.Config, executors),
			Type:    preferred,
			Source:  ExecutorSourcePackagePreferred,
			Warning: "节点声明 " + preferred + " 但没有该类型的注册实例，已合成匿名实例",
		}, nil
	}

	// 4. 未声明：有 image 归为 docker，无 image 走全局默认执行器
	if image != "" {
		// 默认执行器是 docker 且镜像一致时复用其实例（继承 host/registry 等配置）；
		// 镜像不同则继承实例配置合成节点专属条目；无 docker 默认时匿名 docker
		if resolve != nil {
			if def, err := resolve("", true); err == nil && def != nil && def.Type == "docker" {
				return ExecutorResolution{
					Name:   addRegisteredExecutor(node, image, def, executors),
					Type:   "docker",
					Source: ExecutorSourceDockerDefault,
				}, nil
			}
		}
		return ExecutorResolution{
			Name:    addAnonymousExecutor(node, "docker", image, nil, executors),
			Type:    "docker",
			Source:  ExecutorSourceDockerDefault,
			Warning: "节点声明了镜像但没有可复用的 docker 默认实例，已合成匿名实例（请确认镜像内已打包该节点）",
		}, nil
	}

	if resolve != nil {
		def, err := resolve("", true)
		if err != nil {
			return ExecutorResolution{}, err
		}
		return ExecutorResolution{
			Name:   addRegisteredExecutor(node, image, def, executors),
			Type:   def.Type,
			Source: ExecutorSourceGlobalDefault,
		}, nil
	}

	// 无注册表（测试/兼容场景）：匿名 local
	return ExecutorResolution{
		Name:    addAnonymousExecutor(node, "local", image, nil, executors),
		Type:    "local",
		Source:  ExecutorSourceFallback,
		Warning: "没有可用的执行器注册表，已回退匿名 local 执行器",
	}, nil
}

// nodeExecutorSelection workflow YAML 中单个 nodeRef 节点的执行器选择。
// Ref 是用户环境中的具体执行器实例名；Type 是 local/docker 类型级选择。
type nodeExecutorSelection struct {
	Ref  string
	Type string
}

// parseExecutorSelection 解析 config.executor。支持三种写法：
//
//	executor: local                 # 类型级选择
//	executor: docker-gpu            # 具体实例（字符串形式下 local/docker 保留为类型名）
//	executor: {type: docker, ref: docker-gpu}
func parseExecutorSelection(nodeName string, config map[string]interface{}) (*nodeExecutorSelection, error) {
	if config == nil {
		return nil, nil
	}
	raw, ok := config["executor"]
	if !ok || raw == nil {
		return nil, nil
	}

	switch v := raw.(type) {
	case string:
		s := strings.ToLower(strings.TrimSpace(v))
		if s == "" {
			return nil, nil
		}
		if s == "local" || s == "docker" {
			return &nodeExecutorSelection{Type: s}, nil
		}
		return &nodeExecutorSelection{Ref: strings.TrimSpace(v)}, nil
	case map[string]interface{}:
		selection := &nodeExecutorSelection{}
		for key, value := range v {
			s, ok := value.(string)
			if !ok {
				return nil, fmt.Errorf("node %s: config.executor.%s must be a string", nodeName, key)
			}
			switch key {
			case "type":
				selection.Type = strings.ToLower(strings.TrimSpace(s))
			case "ref":
				selection.Ref = strings.TrimSpace(s)
			default:
				return nil, fmt.Errorf("node %s: unknown config.executor key %q (supported: type, ref)", nodeName, key)
			}
		}
		if selection.Type != "" && selection.Type != "local" && selection.Type != "docker" {
			return nil, fmt.Errorf("node %s: unsupported config.executor.type %q (only local and docker are supported)", nodeName, selection.Type)
		}
		if selection.Type == "" && selection.Ref == "" {
			return nil, nil
		}
		return selection, nil
	default:
		return nil, fmt.Errorf("node %s: config.executor must be a string or a map with type/ref", nodeName)
	}
}

// portableExecutorCandidates 返回节点包声明的执行器类型候选顺序：preferredType 第一，
// 其余 supportedTypes 保持声明顺序。
func portableExecutorCandidates(pkg *model.NodePackage) []string {
	if len(pkg.Executor.SupportedTypes) == 0 {
		return nil
	}
	out := make([]string, 0, len(pkg.Executor.SupportedTypes))
	if pkg.Executor.PreferredType != "" {
		out = append(out, pkg.Executor.PreferredType)
	}
	for _, execType := range pkg.Executor.SupportedTypes {
		if execType != pkg.Executor.PreferredType {
			out = append(out, execType)
		}
	}
	return out
}

// ensureExecutorTypeAllowed 校验 workflow 选择的类型是否被节点包允许。
// 旧节点未声明 supportedTypes 时不做限制，保持兼容。
func ensureExecutorTypeAllowed(nodeName string, pkg *model.NodePackage, execType string) error {
	if len(pkg.Executor.SupportedTypes) == 0 {
		return nil
	}
	for _, allowed := range pkg.Executor.SupportedTypes {
		if allowed == execType {
			return nil
		}
	}
	return fmt.Errorf("node %s does not support executor type %q (supportedTypes: %v)", nodeName, execType, pkg.Executor.SupportedTypes)
}

// executorShell 取解析出的执行器条目配置里的 shell。
// 条目来自注册实例（addRegisteredExecutor 写入 inst.Config）或 workflow 内联
// Executors（addAnonymousExecutor 写入 pkg.Executor.Config），两者都带 config.shell。
// 缺失返回空串（由调用方按「未配置」处理）。
func executorShell(executors map[string]core.ExecutorConfig, name string) string {
	ec, ok := executors[name]
	if !ok || ec.Config == nil {
	return ""
	}
	s, _ := ec.Config["shell"].(string)
	return s
}

// nodeWorkRoot 推导节点工作目录的根：Studio 数据目录下的 node-work/。
//
// 资产目录形如 <data.dir>/assets/nodes/<name>@<version>，往上三级即数据目录。
// 为什么不用系统临时目录：宿主机可能对临时目录有额外限制（沙箱/ACL），
// 执行器子进程建不了目录；数据目录是执行器进程自己能写的地方。
// 资产目录缺失（legacy 节点）时返回空串 → 方言退回 %TEMP%。
func nodeWorkRoot(node *model.Node) string {
	if node == nil || node.AssetDir == "" {
		return ""
	}
	dir := node.AssetDir
	for i := 0; i < 3; i++ {
		dir = filepath.Dir(dir)
		if dir == "" || dir == "." || dir == string(filepath.Separator) {
			return ""
		}
	}
	return filepath.Join(dir, "node-work")
}

// addRegisteredExecutor 把注册实例写入 Executors；容器执行器在镜像不一致时复制配置
// 并合成节点专属条目，避免修改共享实例。
func addRegisteredExecutor(node *model.Node, image string, inst *model.Executor, executors map[string]core.ExecutorConfig) string {
	// 同名条目已存在（如续跑快照中的 local）时原样复用：快照的 Executors
	// 只允许新增、不可改删（validateExecutorsAdditive），覆盖实例配置会导致
	// UpdateConfig 校验报 executor cannot be modified
	if _, exists := executors[inst.Name]; exists {
		return inst.Name
	}
	if isContainerExecutor(inst.Type) && image != "" && configImage(inst.Config) != image {
		cfg := copyExecutorConfig(inst.Config)
		cfg["image"] = image
		if name := findCompatibleExecutor(executors, inst.Type, cfg); name != "" {
			return name
		}
		name := synthesizedExecutorName(inst.Name, cfg)
		// 同名但配置不同（镜像相同、其余 config 不同）：补确定性后缀，避免互相覆盖
		if existing, ok := executors[name]; ok &&
			!reflect.DeepEqual(normalizeConfigMap(existing.Config), normalizeConfigMap(cfg)) {
			name = name + "-" + shortConfigHash(cfg)
		}
		executors[name] = core.ExecutorConfig{Type: inst.Type, Description: inst.Description, Config: cfg}
		return name
	}
	executors[inst.Name] = core.ExecutorConfig{
		Type:        inst.Type,
		Description: inst.Description,
		Config:      inst.Config,
	}
	return inst.Name
}

// addAnonymousExecutor 合成节点专属匿名执行器条目并注入节点镜像。
func addAnonymousExecutor(node *model.Node, execType, image string, config map[string]interface{}, executors map[string]core.ExecutorConfig) string {
	name := node.Name + "-executor"
	cfg := config
	if isContainerExecutor(execType) && image != "" && configImage(cfg) != image {
		cfg = copyExecutorConfig(cfg)
		cfg["image"] = image
	}
	executors[name] = core.ExecutorConfig{Type: execType, Config: cfg}
	return name
}

// nodeImage 节点声明的容器镜像（包配置优先于顶层 legacy 字段）
func nodeImage(pkg *model.NodePackage, node *model.Node) string {
	if pkg.Image != "" {
		return pkg.Image
	}
	return node.Image
}

// isContainerExecutor 是否为容器类执行器（image 配置键对其生效）
func isContainerExecutor(execType string) bool {
	return execType == "docker" || execType == "k8s" || execType == "kubernetes"
}

// configImage 执行器条目 config 中的 image 键（未设置返回空串）
func configImage(c map[string]interface{}) string {
	s, _ := c["image"].(string)
	return s
}

// copyExecutorConfig 浅拷贝执行器 config（注入 image 前防止改到共享的实例配置）
func copyExecutorConfig(c map[string]interface{}) map[string]interface{} {
	out := make(map[string]interface{}, len(c)+1)
	for k, v := range c {
		out[k] = v
	}
	return out
}

// findCompatibleExecutor 在 executors 中查找与目标类型/配置完全一致的已有条目。
// 续跑修改快照时，新节点的默认执行器解析优先复用快照中已有的同型同配条目，
// 避免往 Executors（不可变字段，仅允许新增）里写入冗余条目。
// 返回空串表示无可复用条目。多个命中时按名称排序取第一个，保证确定性。
func findCompatibleExecutor(executors map[string]core.ExecutorConfig, execType string, config map[string]interface{}) string {
	names := make([]string, 0, len(executors))
	for name := range executors {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		ex := executors[name]
		if ex.Type != execType {
			continue
		}
		if reflect.DeepEqual(normalizeConfigMap(ex.Config), normalizeConfigMap(config)) {
			return name
		}
	}
	return ""
}

// normalizeConfigMap 将空 map 归一化为 nil，保证 DeepEqual 稳定
func normalizeConfigMap(m map[string]interface{}) map[string]interface{} {
	if len(m) == 0 {
		return nil
	}
	return m
}

// buildEnvMap 组装物化节点的进程环境变量（模板原样写入，由 dag 运行时渲染）：
//  1. 为每个声明的参数生成 `FLOWX_PARAM_<NAME>`（规范写法，见 docs/11-node-package.md 11.7 规则 3）
//  2. 节点包显式声明的 `env` 覆盖同名键（规则 1：env 优先，可用自定义变量名/别名）
//
// 历史行为是「声明了 env 就完全丢弃自动注入」，导致没写进 env 的参数在运行时
// 静默取默认值（checkpoint-loader 的 dtype/offload/use_t5、ksampler 的
// preview_every 都被吞掉）——参数声明即应可注入，env 只做覆盖。
func buildEnvMap(node *model.Node, pkg *model.NodePackage) map[string]string {
	env := make(map[string]string, len(node.Parameters)+len(pkg.Env))
	for _, param := range node.Parameters {
		env[fmt.Sprintf("FLOWX_PARAM_%s", strings.ToUpper(param.Name))] = fmt.Sprintf("{{ Param.%s }}", param.Name)
	}
	for k, v := range pkg.Env {
		env[k] = v
	}
	return env
}

func defaultRunCommand(language, entry string) string {
	lang := strings.ToLower(language)
	switch lang {
	case "python":
		return fmt.Sprintf("python3 %s", entry)
	case "go":
		return fmt.Sprintf("go run %s", entry)
	case "bash", "sh":
		return fmt.Sprintf("bash %s", entry)
	case "node", "javascript", "js":
		return fmt.Sprintf("node %s", entry)
	case "typescript", "ts":
		return fmt.Sprintf("ts-node %s", entry)
	case "ruby":
		return fmt.Sprintf("ruby %s", entry)
	case "php":
		return fmt.Sprintf("php %s", entry)
	default:
		return ""
	}
}

// parseParamBindings 从 workflow YAML 的节点 config.params 中提取参数绑定。
// 值为标量或模板字符串（如 {{ GetWeather.city }}），统一转为 string。
// hasRuntimeAssets 节点是否有 runtime 类资产（含入口，不含 ui 资产）
func hasRuntimeAssets(node *model.Node, pkg *model.NodePackage) bool {
	for rel, asset := range node.FileAssets {
		if asset.Kind != "ui" {
			_ = rel
			return true
		}
	}
	return false
}

// writeAssetFiles 物化入口 + runtime 资产（ui 资产不进执行链路）。
// 入口不在资产库时（迁移的 legacy 节点）回退内联写代码（方言相关：
// bash 是 heredoc，PowerShell 是 here-string）。
func writeAssetFiles(m materializer, node *model.Node, pkg *model.NodePackage) {
	if _, ok := node.FileAssets[pkg.Entry]; ok {
		m.copyAsset(pkg.Entry)
	} else {
		m.writeEntry(pkg.Entry, node.Code)
	}
	for _, rel := range sortedFileAssets(node.FileAssets) {
		if rel == pkg.Entry || node.FileAssets[rel].Kind == "ui" {
			continue
		}
		m.copyAsset(rel)
	}
}

// writeFileHeredoc 生成 heredoc 写文件命令（legacy 路径）
func writeFileHeredoc(sb *strings.Builder, name, content string) {
	fmt.Fprintf(sb, "cat > %s << 'FLOWX_FILE_EOF'\n", name)
	sb.WriteString(content)
	if !strings.HasSuffix(content, "\n") {
		sb.WriteString("\n")
	}
	sb.WriteString("FLOWX_FILE_EOF\n")
}

// bundledRoot 镜像节点代码在镜像内的根目录（与节点镜像 Dockerfile 约定一致）
const bundledRoot = "/opt/flowx-nodes"

// BundledNodeDir 镜像节点（executor.bundled）在容器内的代码目录
func BundledNodeDir(nodeName string) string {
	return bundledRoot + "/" + nodeName
}

// shellQuote 单引号包裹，内部单引号转义为 '\”
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

// sortedKeys 返回 map 的有序键（保证展开输出确定，便于测试与 diff）
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// sortedFileAssets 返回资产索引的有序路径
func sortedFileAssets(m map[string]model.NodeFileAsset) []string {
	return sortedKeys(m)
}

func parseParamBindings(nodeName string, config map[string]interface{}) (map[string]string, error) {
	if config == nil {
		return nil, nil
	}
	raw, ok := config["params"]
	if !ok {
		return nil, nil
	}
	bindings := make(map[string]string)
	switch m := raw.(type) {
	case map[string]interface{}:
		for k, v := range m {
			bindings[k] = fmt.Sprintf("%v", v)
		}
	case map[string]string:
		for k, v := range m {
			bindings[k] = v
		}
	default:
		return nil, fmt.Errorf("node %s: config.params must be a map of parameter bindings", nodeName)
	}
	return bindings, nil
}

// validateBindings 校验 workflow 层绑定的参数名都已在节点包 parameters 中声明
func validateBindings(pkg *model.NodePackage, bindings map[string]string) error {
	if len(bindings) == 0 {
		return nil
	}
	declared := make(map[string]bool, len(pkg.Parameters))
	for _, p := range pkg.Parameters {
		declared[p.Name] = true
	}
	for name := range bindings {
		if !declared[name] {
			return fmt.Errorf("config.params references undeclared parameter %q of node %s", name, pkg.Name)
		}
	}
	return nil
}
