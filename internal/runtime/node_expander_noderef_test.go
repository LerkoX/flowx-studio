package runtime

import (
	"strings"
	"testing"

	"github.com/LerkoX/flowx-studio/internal/model"
	"gopkg.in/yaml.v3"
)

// P-C2 回归：展开器对「节点缺 config.nodeRef」必须报明确错误，不允许静默跳过。
// 此前 `if ref == "" { continue }` 会把顶层 nodeRef 笔误（core.NodeConfig 无该字段，
// yaml 解码静默丢弃）与空壳节点悄悄放行 → dag 对空 steps 直接 success（无日志、
// 无输出，102 节点 525ms 假成功事故）。

func lookupEcho(t *testing.T) func(string) (*model.Node, error) {
	t.Helper()
	pkg := &model.NodePackage{
		Name:        "echo",
		DisplayName: "回声",
		Language:    "bash",
		Entry:       "main.sh",
	}
	return func(name string) (*model.Node, error) {
		if name != "echo" {
			return nil, nil
		}
		return &model.Node{
			Name:          pkg.Name,
			DisplayName:   pkg.DisplayName,
			Language:      pkg.Language,
			Entry:         pkg.Entry,
			Code:          "echo text=hello\n",
			PackageConfig: pkg,
		}, nil
	}
}

// 顶层 nodeRef 笔误：报错要含节点 id、期望写法与迁移指引（含检测到的值）
func TestExpandWorkflowConfig_TopLevelNodeRefRejected(t *testing.T) {
	wfYAML := `Name: toplevel-ref
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    nodeRef: echo@1.1.0
`
	_, err := ExpandWorkflowConfig(wfYAML, lookupEcho(t))
	if err == nil {
		t.Fatal("ExpandWorkflowConfig() expected error for top-level nodeRef, got nil")
	}
	for _, want := range []string{`node "A"`, "missing config.nodeRef", "nodeRef 必须写在 config 下", "echo@1.1.0"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should contain %q", err.Error(), want)
		}
	}
}

// 完全缺 nodeRef 的空壳节点：同样报错（否则 dag 空跑 success）
func TestExpandWorkflowConfig_MissingNodeRefRejected(t *testing.T) {
	wfYAML := `Name: hollow
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    name: 空壳
    config:
      params:
        message: hello
`
	_, err := ExpandWorkflowConfig(wfYAML, lookupEcho(t))
	if err == nil {
		t.Fatal("ExpandWorkflowConfig() expected error for node without nodeRef/steps, got nil")
	}
	if !strings.Contains(err.Error(), `node "A"`) || !strings.Contains(err.Error(), "missing config.nodeRef") {
		t.Fatalf("error %q should name the node and the missing field", err.Error())
	}
}

// config.nodeRef 非字符串：同样静默跳过的隐患，必须报错
func TestExpandWorkflowConfig_NonStringNodeRefRejected(t *testing.T) {
	wfYAML := `Name: badref
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    config:
      nodeRef:
        name: echo
`
	_, err := ExpandWorkflowConfig(wfYAML, lookupEcho(t))
	if err == nil || !strings.Contains(err.Error(), `node "A"`) || !strings.Contains(err.Error(), "must be a string") {
		t.Fatalf("ExpandWorkflowConfig() error = %v, want non-string nodeRef error naming node A", err)
	}
}

// 正常 YAML 不受影响：config.nodeRef 节点照常展开为带 steps 的物化节点
func TestExpandWorkflowConfig_ValidNodeRefStillExpands(t *testing.T) {
	wfYAML := `Name: ok
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    config:
      nodeRef: echo
`
	out, err := ExpandWorkflowConfig(wfYAML, lookupEcho(t))
	if err != nil {
		t.Fatalf("ExpandWorkflowConfig() error = %v", err)
	}
	var cfg struct {
		Nodes map[string]struct {
			Steps []struct {
				Name string `yaml:"name"`
				Run  string `yaml:"run"`
			} `yaml:"steps"`
			Config map[string]interface{} `yaml:"config"`
		} `yaml:"Nodes"`
	}
	if err := yaml.Unmarshal([]byte(out), &cfg); err != nil {
		t.Fatalf("expanded yaml not parseable: %v", err)
	}
	node := cfg.Nodes["A"]
	if len(node.Steps) == 0 {
		t.Fatal("nodeRef node should expand to steps")
	}
	if node.Config["nodeRef"] != "echo@0" {
		t.Fatalf("nodeRef = %v, want echo@0", node.Config["nodeRef"])
	}
}

// 内联 steps 节点与已物化节点（steps + config.nodeRef，来自执行快照）保持原样跳过
func TestExpandWorkflowConfig_InlineAndMaterializedNodesSkipped(t *testing.T) {
	wfYAML := `Name: mixed
Graph: |
  stateDiagram-v2
    [*] --> Inline
    Inline --> Materialized
    Materialized --> [*]
Nodes:
  Inline:
    executor: local-shell
    steps:
      - name: run
        run: echo inline
  Materialized:
    executor: local-shell
    steps:
      - name: run
        run: echo materialized
    config:
      nodeRef: echo@1.1.0
`
	out, err := ExpandWorkflowConfig(wfYAML, lookupEcho(t))
	if err != nil {
		t.Fatalf("ExpandWorkflowConfig() error = %v", err)
	}
	if !strings.Contains(out, "echo inline") || !strings.Contains(out, "echo materialized") {
		t.Fatalf("inline/materialized steps should be preserved verbatim:\n%s", out)
	}
}
