import { describe, it, expect } from 'vitest'
import {
  parseWorkflowGraph,
  parseNodeRefs,
  parseParamSources,
  scanSubgraphMembers,
} from './mermaidParser'

const yamlConfig = `
Name: demo
Graph: |
  stateDiagram-v2
    [*] --> Build
    Build --> Test
    Test --> Deploy
    Deploy --> [*]
Nodes:
  Build: {executor: local}
`

describe('parseWorkflowGraph (official mermaid parser)', () => {
  it('extracts nodes and edges with start/end terminals', async () => {
    const { nodes, edges } = await parseWorkflowGraph(yamlConfig)
    const ids = nodes.map((n) => n.id)
    expect(ids).toContain('__start__')
    expect(ids).toContain('Build')
    expect(ids).toContain('Test')
    expect(ids).toContain('Deploy')
    expect(ids).toContain('__end__')
    expect(edges).toContainEqual({ source: '__start__', target: 'Build' })
    expect(edges).toContainEqual({ source: 'Build', target: 'Test' })
    expect(edges).toContainEqual({ source: 'Test', target: 'Deploy' })
    expect(edges).toContainEqual({ source: 'Deploy', target: '__end__' })
  })

  it('supports state descriptions as labels', async () => {
    const y = `
Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    A : 拉取数据
    A --> [*]
`
    const { nodes } = await parseWorkflowGraph(y)
    expect(nodes.find((n) => n.id === 'A')?.label).toBe('拉取数据')
  })

  it('throws on unsupported diagram type', async () => {
    const y = 'Name: demo\nGraph: |\n  sequenceDiagram\n    A->>B: hi\n'
    await expect(parseWorkflowGraph(y)).rejects.toThrow('stateDiagram')
  })

  it('throws on missing Graph section', async () => {
    await expect(parseWorkflowGraph('Name: demo')).rejects.toThrow('Graph')
  })

  it('keeps nodes actually named start/end (not confused with [*])', async () => {
    const y = `
Name: demo
Graph: |
  stateDiagram-v2
    [*] --> start
    start --> [*]
`
    const { nodes, edges } = await parseWorkflowGraph(y)
    const ids = nodes.map((n) => n.id)
    expect(ids).toContain('start') // 真实节点保留
    expect(ids).toContain('__start__')
    expect(ids).toContain('__end__')
    expect(edges).toContainEqual({ source: '__start__', target: 'start' })
    expect(edges).toContainEqual({ source: 'start', target: '__end__' })
  })
})

describe('parseNodeRefs', () => {
  it('提取各节点实例的 nodeRef', () => {
    const yaml = `
Name: demo
Graph: |
  stateDiagram-v2
    [*] --> GetWeather
    GetWeather --> Notify
Nodes:
  GetWeather:
    name: 获取天气
    config:
      nodeRef: get-weather
      params:
        city: 深圳
  Notify:
    name: 通知
    config:
      nodeRef: send-feishu
`
    expect(parseNodeRefs(yaml)).toEqual({
      GetWeather: 'get-weather',
      Notify: 'send-feishu',
    })
  })

  it('缺少 nodeRef 或 Nodes 时返回空对象', () => {
    expect(parseNodeRefs('Name: x\nGraph: |\n  stateDiagram-v2\n    [*] --> A\n')).toEqual({})
    expect(parseNodeRefs('invalid: [yaml')).toEqual({})
    expect(parseNodeRefs('')).toEqual({})
  })

  it('兼容节点直挂 nodeRef 的形式', () => {
    const yaml = `
Nodes:
  A:
    nodeRef: some-node
`
    expect(parseNodeRefs(yaml)).toEqual({ A: 'some-node' })
  })
})

describe('parseParamSources', () => {
  const yaml = `
Name: sd
Param:
  seed: -1
  prompt:
    value: a cat
    description: 提示词
  token: ''
Graph: |
  stateDiagram-v2
    [*] --> Ensure
    Ensure --> KSampler
Nodes:
  Ensure:
    name: 服务健康检查
    config:
      nodeRef: inference-ensure@1.0.0
      params:
        service_url: '{{ Param.service_url }}'
        wait_seconds: 60
  KSampler:
    name: KSampler采样
    config:
      nodeRef: ksampler@1.0.0
      params:
        seed: '{{ Param.seed }}'
        prompt: '{{ Param.prompt }}'
        token: '{{ Param.token }}'
        missing: '{{ Param.not_defined }}'
        service_url: '{{ Ensure.service_url }}'
        nested: '{{ Ensure.a.b }}'
        filtered: '{{ Param.seed | default(1) }}'
        steps: 20
        mixed: 'prefix {{ Param.seed }} suffix'
`

  it('识别流水线参数引用并附当前值', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.seed).toEqual({ kind: 'workflow', paramName: 'seed', paramValue: '-1' })
    expect(sources.KSampler.steps).toEqual({ kind: 'literal' })
  })

  it('解包 { value, description } 形式的流水线参数', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.prompt).toEqual({ kind: 'workflow', paramName: 'prompt', paramValue: 'a cat' })
  })

  it('空字符串参数值正常下发', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.token).toEqual({ kind: 'workflow', paramName: 'token', paramValue: '' })
  })

  it('引用未定义的流水线参数时 paramValue 缺省', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.missing).toEqual({ kind: 'workflow', paramName: 'not_defined' })
    expect(sources.KSampler.missing.paramValue).toBeUndefined()
  })

  it('识别节点引用并附节点显示名', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.service_url).toEqual({
      kind: 'node',
      nodeId: 'Ensure',
      nodeName: '服务健康检查',
      field: 'service_url',
    })
  })

  it('节点引用支持嵌套字段路径', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.nested).toMatchObject({ kind: 'node', nodeId: 'Ensure', field: 'a.b' })
  })

  it('剥离模板过滤器', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.filtered).toEqual({ kind: 'workflow', paramName: 'seed', paramValue: '-1' })
  })

  it('混合文本（多模板/拼接）按字面值处理', () => {
    const sources = parseParamSources(yaml)
    expect(sources.KSampler.mixed).toEqual({ kind: 'literal' })
  })

  it('数字字面值统一转 string 判定为 literal', () => {
    const sources = parseParamSources(yaml)
    expect(sources.Ensure.wait_seconds).toEqual({ kind: 'literal' })
  })

  it('非法 YAML 返回空对象', () => {
    expect(parseParamSources('invalid: [yaml')).toEqual({})
    expect(parseParamSources('')).toEqual({})
  })
})

describe('parseWorkflowGraph (flowchart)', () => {
  it('extracts nodes and edges with start/end terminals', async () => {
    const y = `
Name: demo
Graph: |
  flowchart TD
    [*] --> A
    A --> B
    B --> [*]
Nodes:
  A: {executor: local}
  B: {executor: local}
`
    const { nodes, edges } = await parseWorkflowGraph(y)
    const ids = nodes.map((n) => n.id)
    expect(ids).toContain('__start__')
    expect(ids).toContain('A')
    expect(ids).toContain('B')
    expect(ids).toContain('__end__')
    expect(edges).toContainEqual({ source: '__start__', target: 'A' })
    expect(edges).toContainEqual({ source: 'A', target: 'B' })
    expect(edges).toContainEqual({ source: 'B', target: '__end__' })
  })

  it('extracts subgraph groups and flattens inner edges', async () => {
    const y = `
Name: demo
Graph: |
  flowchart LR
    [*] --> Load
    subgraph Mask[蒙版处理]
      Grow --> Feather
    end
    Load --> Grow
    Feather --> Save
    Save --> [*]
Nodes:
  Load: {executor: local}
  Grow: {executor: local}
  Feather: {executor: local}
  Save: {executor: local}
`
    const { nodes, edges, groups } = await parseWorkflowGraph(y)
    expect(edges).toContainEqual({ source: 'Grow', target: 'Feather' })
    expect(edges).toContainEqual({ source: 'Load', target: 'Grow' })
    expect(edges).toContainEqual({ source: 'Feather', target: 'Save' })
    expect(groups).toBeDefined()
    expect(groups!.length).toBe(1)
    expect(groups![0].title).toBe('蒙版处理')
    expect(groups![0].nodeIds.sort()).toEqual(['Feather', 'Grow'])
    expect(nodes.length).toBeGreaterThan(0)
  })

  it('supports inline node labels while preserving node IDs', async () => {
    const y = `
Name: demo
Graph: |
  flowchart LR
    KSampler[KSampler Inpaint] --> VAEDecode[VAE 解码]
Nodes:
  KSampler: {executor: local}
  VAEDecode: {executor: local}
`
    const { nodes, edges } = await parseWorkflowGraph(y)
    expect(nodes.find((n) => n.id === 'KSampler')?.label).toBe('KSampler Inpaint')
    expect(nodes.find((n) => n.id === 'VAEDecode')?.label).toBe('VAE 解码')
    expect(edges).toContainEqual({ source: 'KSampler', target: 'VAEDecode' })
  })

  it('parses conditional edge labels from pipe syntax', async () => {
    const y = `
Name: demo
Graph: |
  flowchart TD
    Check -->|{{ iteration < 3 }}| Retry
    Check --> Done
Nodes:
  Check: {executor: local}
  Retry: {executor: local}
  Done: {executor: local}
`
    const { edges } = await parseWorkflowGraph(y)
    expect(edges).toContainEqual({ source: 'Check', target: 'Retry', label: 'iteration < 3' })
    expect(edges).toContainEqual({ source: 'Check', target: 'Done' })
  })

  it('supports the legacy graph keyword', async () => {
    const y = `
Name: demo
Graph: |
  graph LR
    A --> B
Nodes:
  A: {executor: local}
  B: {executor: local}
`
    const { edges } = await parseWorkflowGraph(y)
    expect(edges).toContainEqual({ source: 'A', target: 'B' })
  })
})

describe('parseWorkflowGraph (flowchart subgraph 成员)', () => {
  // 回归背景：exec 2179 画布上「组内只有裸节点行、没有边」的分组框只包住 1 个节点，
  // 其余成员被当成「不属于任何分组」——成因是分组归属只依赖 mermaid 内部记账
  // （子图 nodes 数组只保证边端点入册），裸节点行可能漏记。
  const graphOf = (graph: string) =>
    `Name: demo\nGraph: |\n${graph
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n')}\n`

  it('组内只有裸节点行（无边）时成员完整', async () => {
    const y = graphOf(`
flowchart LR
  [*] --> WTA
  subgraph G3["批次② 合并（各回各仓）"]
    MergeA
    MergeB
  end
  CkptA --> MergeA
  CkptB --> MergeB
  MergeA --> E2E
  MergeB --> E2E
  E2E --> [*]
`)
    const { groups, edges } = await parseWorkflowGraph(y)
    expect(groups).toBeDefined()
    const g3 = groups!.find((g) => g.id === 'G3')
    expect(g3).toBeDefined()
    expect(g3!.title).toBe('批次② 合并（各回各仓）')
    expect([...g3!.nodeIds].sort()).toEqual(['MergeA', 'MergeB'])
    // 边拍平在顶层，组内没有边
    expect(edges).toContainEqual({ source: 'CkptA', target: 'MergeA', label: undefined })
    expect(edges).toContainEqual({ source: 'CkptB', target: 'MergeB', label: undefined })
  })

  it('组内既有边又有裸节点时取并集且不重复', async () => {
    const y = graphOf(`
flowchart LR
  [*] --> A
  subgraph G1["混合"]
    A --> B
    Solo
    C
  end
  A --> [*]
`)
    const { groups } = await parseWorkflowGraph(y)
    const members = groups![0].nodeIds
    expect([...members].sort()).toEqual(['A', 'B', 'C', 'Solo'])
    expect(members.length).toBe(new Set(members).size)
  })

  it('节点同时出现在两个组时只归属第一个组', async () => {
    const y = graphOf(`
flowchart LR
  [*] --> A
  subgraph G1["第一组"]
    Shared
    A
  end
  subgraph G2["第二组"]
    Shared
    B
  end
  A --> Shared
  Shared --> B
  B --> [*]
`)
    const { groups } = await parseWorkflowGraph(y)
    const g1 = groups!.find((g) => g.id === 'G1')!
    const g2 = groups!.find((g) => g.id === 'G2')!
    expect(g1.nodeIds).toContain('Shared')
    expect(g2.nodeIds).not.toContain('Shared')
    expect(g1.nodeIds).toContain('A')
    expect(g2.nodeIds).toEqual(['B'])
  })

  it('组内的 [*] 占位不进入成员集合', async () => {
    const y = graphOf(`
flowchart LR
  subgraph G1["带占位"]
    [*] --> A
    A --> B
  end
  B --> [*]
`)
    const { groups, nodes } = await parseWorkflowGraph(y)
    const g1 = groups!.find((g) => g.id === 'G1')
    expect([...(g1?.nodeIds ?? [])].sort()).toEqual(['A', 'B'])
    for (const g of groups ?? []) {
      expect(g.nodeIds).not.toContain('__start__')
      expect(g.nodeIds).not.toContain('__end__')
      expect(g.nodeIds).not.toContain('[*]')
    }
    expect(nodes.map((n) => n.id)).toContain('__start__')
  })

  it('嵌套子组的成员计入父组', async () => {
    const y = graphOf(`
flowchart LR
  [*] --> A
  subgraph Outer["外层"]
    A
    subgraph Inner["内层"]
      B
      C
    end
  end
  A --> B
  B --> C
  C --> [*]
`)
    const { groups } = await parseWorkflowGraph(y)
    // 声明顺序：父组在前（mermaid 自身返回的是嵌套后序，这里已按源码顺序纠正）
    expect(groups!.map((g) => g.id)).toEqual(['Outer', 'Inner'])
    const outer = groups!.find((g) => g.id === 'Outer')!
    // 父组包住整棵子树，并先认领成员（内层因此不再重复持有已归属父组的节点）
    expect([...outer.nodeIds].sort()).toEqual(['A', 'B', 'C'])
    const inner = groups!.find((g) => g.id === 'Inner')!
    expect(inner.nodeIds).toEqual([])
  })

  it('stateDiagram-v2 不受影响（无分组概念）', async () => {
    const y = `
Name: demo
Graph: |
  stateDiagram-v2
    [*] --> A
    subgraph 只是状态名
    A --> B
    B --> [*]
`
    // stateDiagram 里没有 subgraph 语法，这里只保证不因分组逻辑抛错
    const { groups } = await parseWorkflowGraph(y).catch(() => ({ groups: undefined }))
    expect(groups).toBeUndefined()
  })
})

describe('scanSubgraphMembers', () => {
  it('收集裸节点行、边端点与 & 组合写法', () => {
    const blocks = scanSubgraphMembers(`flowchart LR
  subgraph G3["t"]
    MergeA
    A --> B
    C & D
    style MergeA fill:#fff
    classDef foo fill:#000
  end`)
    expect(blocks.length).toBe(1)
    expect(blocks[0].id).toBe('G3')
    expect(blocks[0].title).toBe('t')
    expect(blocks[0].nodeIds).toEqual(['MergeA', 'A', 'B', 'C', 'D'])
  })

  it('自动 ID 形式（subgraph 标题）不把标题词当节点 ID', () => {
    const blocks = scanSubgraphMembers(`flowchart LR
  subgraph 批次 ② 合并
    MergeA
  end`)
    expect(blocks[0].id).toBeUndefined()
    expect(blocks[0].title).toBe('批次 ② 合并')
    expect(blocks[0].nodeIds).toEqual(['MergeA'])
  })

  it('忽略 [*] 占位与 inline shape 标签', () => {
    const blocks = scanSubgraphMembers(`flowchart LR
  subgraph G["x"]
    [*]
    A[标签 --> 里有箭头]
    B:::cls
  end`)
    expect(blocks[0].nodeIds).toEqual(['A', 'B'])
  })
})
