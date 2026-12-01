package runtime

import (
	"testing"

	"github.com/LerkoX/flowx-studio/internal/model"
	"github.com/LerkoX/flowx/core"
	"gopkg.in/yaml.v3"
)

// TestExpandWorkflowConfig_KeepsExplicitNodeName 覆盖「YAML 里的节点标题被展开器覆盖」：
// 展开时节点 Name 默认取节点包 DisplayName，若不保留 YAML 显式 name，
// 同一张图里多个同包节点在画布上全叫「Vibe Coding (pi)」（exec 2151 实测）。
func TestExpandWorkflowConfig_KeepsExplicitNodeName(t *testing.T) {
	node := &model.Node{
		Name:        "echo",
		DisplayName: "Echo",
		Version:     "1.0.0",
		Language:    "bash",
		Entry:       "main.sh",
		Code:        "echo hi\n",
	}

	wfYAML := `Name: test-wf
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A:
    name: 探查 · 现状
    config:
      nodeRef: echo
  B:
    config:
      nodeRef: echo
`
	out, err := ExpandWorkflowConfig(wfYAML, func(string) (*model.Node, error) { return node, nil },
		func(ref string, useDefault bool) (*model.Executor, error) {
			return &model.Executor{Name: "local", Type: "local"}, nil
		})
	if err != nil {
		t.Fatalf("ExpandWorkflowConfig() error = %v", err)
	}

	var cfg core.WorkflowConfig
	if err := yaml.Unmarshal([]byte(out), &cfg); err != nil {
		t.Fatalf("unmarshal expanded yaml: %v", err)
	}
	if got := cfg.Nodes["A"].Name; got != "探查 · 现状" {
		t.Errorf("显式 name 应被保留，got %q", got)
	}
	// 未写 name 的节点沿用节点包 displayName
	if got := cfg.Nodes["B"].Name; got != "Echo" {
		t.Errorf("未写 name 时应回退到节点包 displayName，got %q", got)
	}
}
