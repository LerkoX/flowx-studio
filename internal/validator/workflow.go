package validator

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/LerkoX/flowx-studio/internal/model"
	"gopkg.in/yaml.v3"
)

// WorkflowValidator 工作流 YAML 校验器
type WorkflowValidator struct{}

// NewWorkflowValidator 创建校验器
func NewWorkflowValidator() *WorkflowValidator {
	return &WorkflowValidator{}
}

// Validate 校验工作流 YAML
func (v *WorkflowValidator) Validate(cfg string) error {
	if strings.TrimSpace(cfg) == "" {
		return fmt.Errorf("yaml_config is empty")
	}

	var doc map[string]interface{}
	if err := yaml.Unmarshal([]byte(cfg), &doc); err != nil {
		return fmt.Errorf("failed to parse YAML: %w", err)
	}

	if err := v.requireString(doc, "Name"); err != nil {
		return err
	}

	nodes, ok := doc["Nodes"]
	if !ok {
		return fmt.Errorf("missing required field 'Nodes'")
	}
	nodeMap, ok := nodes.(map[string]interface{})
	if !ok {
		return fmt.Errorf("'Nodes' must be a map")
	}
	if len(nodeMap) == 0 {
		return fmt.Errorf("'Nodes' must not be empty")
	}

	graph, ok := doc["Graph"]
	if !ok {
		return fmt.Errorf("missing required field 'Graph'")
	}
	graphStr, ok := graph.(string)
	if !ok || strings.TrimSpace(graphStr) == "" {
		return fmt.Errorf("'Graph' must be a non-empty string")
	}
	if err := v.validateGraph(graphStr); err != nil {
		return err
	}

	if err := v.validateNodeRefs(nodeMap); err != nil {
		return err
	}

	if err := v.validateExecutors(doc, nodeMap); err != nil {
		return err
	}

	return nil
}

// ValidateWorkflow 校验工作流模型
func (v *WorkflowValidator) ValidateWorkflow(wf *model.Workflow) error {
	if strings.TrimSpace(wf.Name) == "" {
		return fmt.Errorf("name is required")
	}
	if strings.TrimSpace(wf.YAMLConfig) == "" {
		return fmt.Errorf("yaml_config is required")
	}
	return v.Validate(wf.YAMLConfig)
}

func (v *WorkflowValidator) requireString(doc map[string]interface{}, key string) error {
	val, ok := doc[key]
	if !ok {
		return fmt.Errorf("missing required field '%s'", key)
	}
	str, ok := val.(string)
	if !ok || strings.TrimSpace(str) == "" {
		return fmt.Errorf("'%s' must be a non-empty string", key)
	}
	return nil
}

func (v *WorkflowValidator) validateGraph(graph string) error {
	lines := strings.Split(graph, "\n")
	foundHeader := false
	foundTransition := false

	// 兼容 stateDiagram（A --> B: label）与 flowchart（A[文本] -->|label| B）两种边语法
	transitionRegex := regexp.MustCompile(`^\s*(\[\*\]|[\w-]+(\[[^\]]*\])?)\s*-->(\|[^|]*\|)?\s*(\[\*\]|[\w-]+(\[[^\]]*\])?)`)

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "%%") {
			continue
		}
		if strings.HasPrefix(trimmed, "stateDiagram") ||
			trimmed == "flowchart" || strings.HasPrefix(trimmed, "flowchart ") ||
			trimmed == "graph" || strings.HasPrefix(trimmed, "graph ") {
			foundHeader = true
			continue
		}
		if transitionRegex.MatchString(line) {
			foundTransition = true
		}
	}

	if !foundHeader {
		return fmt.Errorf("'Graph' must start with 'stateDiagram-v2' or 'flowchart <方向>'（如 flowchart TD）")
	}
	if !foundTransition {
		return fmt.Errorf("'Graph' must contain at least one state transition (e.g. A --\u003e B)")
	}

	return nil
}

// validateNodeRefs 校验每个节点都「可执行」：要么引用节点包（config.nodeRef，
// 执行前由展开器物化为 steps），要么自带内联 steps（纯 flowx 节点 / 执行快照中
// 已物化的节点）。两者皆无的节点会在 dag 运行时被空跑——executeNode 对空 steps
// 直接返回 success（不执行任何命令、不产生日志与输出）。
//
// 高频笔误是把 nodeRef 写在节点顶层：core.NodeConfig 没有顶层 nodeRef 字段，
// YAML 解码时被静默丢弃 → 展开器跳过 → 整张图「秒跑完」却什么都没做
// （102 节点 525ms 假成功事故）。这里在 create/update/执行前就把问题拦下，
// 错误信息指出节点与期望写法；不做自动纠正（静默改写用户 YAML 更糟），
// 顶层 nodeRef 的存量数据按错误信息里的迁移指引手工修复。
func (v *WorkflowValidator) validateNodeRefs(nodeMap map[string]interface{}) error {
	for nodeName, nodeVal := range nodeMap {
		nodeObj, ok := nodeVal.(map[string]interface{})
		if !ok {
			continue
		}
		ref, err := configNodeRef(nodeName, nodeObj)
		if err != nil {
			return err
		}
		if ref != "" {
			continue
		}
		if hasInlineSteps(nodeObj) {
			continue // 内联节点 / 已物化节点：自带可执行 steps
		}
		if hint := topLevelNodeRefHint(nodeObj); hint != "" {
			return fmt.Errorf("node '%s': missing config.nodeRef（nodeRef 必须写在 config 下，而不是节点顶层）：%s", nodeName, hint)
		}
		return fmt.Errorf("node '%s': missing config.nodeRef（nodeRef 必须写在 config 下，而不是节点顶层）；节点必须提供 config.nodeRef（节点包引用）或内联 steps", nodeName)
	}
	return nil
}

// configNodeRef 读取节点 config.nodeRef。规则：
//   - 缺失/nil/空串 → ("", nil)：按「缺 nodeRef」处理
//   - 类型不是字符串 → 明确报错（展开器对非字符串 nodeRef 同样无法识别，
//     静默跳过的后果与顶层 nodeRef 相同）
func configNodeRef(nodeName string, nodeObj map[string]interface{}) (string, error) {
	cfgMap, _ := nodeObj["config"].(map[string]interface{})
	raw, ok := cfgMap["nodeRef"]
	if !ok || raw == nil {
		return "", nil
	}
	s, ok := raw.(string)
	if !ok {
		return "", fmt.Errorf("node '%s': config.nodeRef must be a string, got %T", nodeName, raw)
	}
	return strings.TrimSpace(s), nil
}

// hasInlineSteps 节点是否声明了非空内联 steps
func hasInlineSteps(nodeObj map[string]interface{}) bool {
	steps, ok := nodeObj["steps"].([]interface{})
	return ok && len(steps) > 0
}

// topLevelNodeRefHint 检测节点顶层是否写了 nodeRef（含大小写变体），
// 命中时返回迁移指引片段（含用户实际写的键名与值）。
func topLevelNodeRefHint(nodeObj map[string]interface{}) string {
	for k, v := range nodeObj {
		if k == "config" || v == nil {
			continue
		}
		if strings.EqualFold(k, "nodeRef") {
			return fmt.Sprintf("检测到顶层 %s: %v，请移动到 config 下（config:\n      nodeRef: %v）", k, v, v)
		}
	}
	return ""
}

func (v *WorkflowValidator) validateExecutors(doc map[string]interface{}, nodeMap map[string]interface{}) error {
	executors, ok := doc["Executors"]
	if !ok {
		return nil // Executors optional? still validate referenced if present
	}
	execMap, ok := executors.(map[string]interface{})
	if !ok {
		return fmt.Errorf("'Executors' must be a map")
	}

	for nodeName, nodeVal := range nodeMap {
		nodeObj, ok := nodeVal.(map[string]interface{})
		if !ok {
			continue
		}
		// nodeRef 节点的 executor 由运行时展开器根据节点包能力/偏好或 config.executor
		// 自动补充；混合内联节点 + nodeRef 节点时，不要求编写态重复声明。
		if cfgMap, ok := nodeObj["config"].(map[string]interface{}); ok {
			if ref, _ := cfgMap["nodeRef"].(string); strings.TrimSpace(ref) != "" {
				continue
			}
		}
		execName, ok := nodeObj["executor"].(string)
		if !ok || execName == "" {
			return fmt.Errorf("node '%s' must have a non-empty 'executor'", nodeName)
		}
		if _, exists := execMap[execName]; !exists {
			return fmt.Errorf("node '%s' references undefined executor '%s'", nodeName, execName)
		}
	}

	return nil
}
