package validator

import (
	"strings"
	"testing"
)

func TestWorkflowValidator_NodeRefDoesNotNeedExecutorWhenExecutorsPresent(t *testing.T) {
	yamlConfig := `Name: mixed
Graph: |
  stateDiagram-v2
    [*] --> Inline
    Inline --> Referenced
    Referenced --> [*]
Nodes:
  Inline:
    executor: local-shell
    steps:
      - name: run
        run: echo hi
  Referenced:
    config:
      nodeRef: echo
      executor:
        type: local
Executors:
  local-shell:
    type: local
    config:
      shell: bash
`
	if err := NewWorkflowValidator().Validate(yamlConfig); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
}

func TestWorkflowValidator_InlineNodeStillRequiresDefinedExecutor(t *testing.T) {
	yamlConfig := `Name: invalid
Graph: |
  stateDiagram-v2
    [*] --> Inline
    Inline --> [*]
Nodes:
  Inline:
    executor: missing
    steps:
      - name: run
        run: echo hi
Executors:
  local-shell:
    type: local
`
	err := NewWorkflowValidator().Validate(yamlConfig)
	if err == nil || !strings.Contains(err.Error(), "undefined executor") {
		t.Fatalf("Validate() error = %v, want undefined executor", err)
	}
}

func TestWorkflowValidator_FlowchartHeaderAccepted(t *testing.T) {
	yamlConfig := `Name: flowchart-demo
Graph: |
  flowchart TD
    [*] --> A
    subgraph G[分组]
      A --> B
    end
    B -->|{{ iteration < 3 }}| A
    B --> [*]
Nodes:
  A:
    executor: local-shell
    steps:
      - name: run
        run: echo a
  B:
    executor: local-shell
    steps:
      - name: run
        run: echo b
Executors:
  local-shell:
    type: local
`
	if err := NewWorkflowValidator().Validate(yamlConfig); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
}

func TestWorkflowValidator_MissingHeaderStillRejected(t *testing.T) {
	yamlConfig := `Name: bad
Graph: |
  A --> B
Nodes:
  A:
    executor: local-shell
    steps:
      - name: run
        run: echo a
  B:
    executor: local-shell
    steps:
      - name: run
        run: echo b
Executors:
  local-shell:
    type: local
`
	if err := NewWorkflowValidator().Validate(yamlConfig); err == nil {
		t.Fatal("Validate() expected error for missing diagram header")
	}
}

// P-C2 回归：nodeRef 写在节点顶层时必须报明确错误（不能静默跳过后空跑成功）。
// core.NodeConfig 没有顶层 nodeRef 字段，YAML 解码时被静默丢弃，此前整张图
// 会「秒跑完」却什么都没做（102 节点 525ms 假成功事故）。
func TestWorkflowValidator_TopLevelNodeRefRejected(t *testing.T) {
	yamlConfig := `Name: toplevel-ref
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    nodeRef: echo@1.1.0
`
	err := NewWorkflowValidator().Validate(yamlConfig)
	if err == nil {
		t.Fatal("Validate() expected error for top-level nodeRef")
	}
	for _, want := range []string{"A", "missing config.nodeRef", "nodeRef 必须写在 config 下"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should contain %q", err.Error(), want)
		}
	}
	// 迁移指引：错误信息要指出检测到的顶层值与期望写法
	if !strings.Contains(err.Error(), "echo@1.1.0") || !strings.Contains(err.Error(), "迁移") && !strings.Contains(err.Error(), "config") {
		t.Fatalf("error %q should carry migration hint", err.Error())
	}
}

// 节点既无 config.nodeRef 也无内联 steps：展开后是空壳，dag 会空跑报 success，必须拦截
func TestWorkflowValidator_NodeWithoutNodeRefOrStepsRejected(t *testing.T) {
	yamlConfig := `Name: hollow
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> [*]
Nodes:
  A:
    name: 空壳节点
`
	err := NewWorkflowValidator().Validate(yamlConfig)
	if err == nil {
		t.Fatal("Validate() expected error for node without nodeRef/steps")
	}
	if !strings.Contains(err.Error(), "'A'") || !strings.Contains(err.Error(), "missing config.nodeRef") {
		t.Fatalf("error %q should name the node and the missing field", err.Error())
	}
}

// config.nodeRef 类型不对（非字符串）同样无法被展开器识别，必须报错
func TestWorkflowValidator_NonStringNodeRefRejected(t *testing.T) {
	yamlConfig := `Name: badref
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
	err := NewWorkflowValidator().Validate(yamlConfig)
	if err == nil || !strings.Contains(err.Error(), "'A'") || !strings.Contains(err.Error(), "must be a string") {
		t.Fatalf("Validate() error = %v, want non-string nodeRef error naming node A", err)
	}
}

// 正常 YAML 不受影响：config.nodeRef 节点与内联 steps 节点混排仍通过
func TestWorkflowValidator_ValidNodeShapesStillAccepted(t *testing.T) {
	yamlConfig := `Name: ok
Graph: |
  stateDiagram-v2
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A:
    config:
      nodeRef: echo
  B:
    executor: local-shell
    steps:
      - name: run
        run: echo b
`
	if err := NewWorkflowValidator().Validate(yamlConfig); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
}
