# FlowX Studio

[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

**FlowX Studio** 是一个基于 [FlowX](https://github.com/LerkoX/flowx) 核心引擎构建的
AI 驱动可视化工作流平台：用户用自然语言描述需求，AI 完成节点接入、工作流编排、执行与监控；
画布上的 Mermaid 图即工作流，所见即所跑。

## 仓库关系

| 仓库 | 角色 |
|---|---|
| [flowx](https://github.com/LerkoX/flowx) | FlowX 核心引擎（DAG 执行、多后端执行器、模板引擎），以 Go Module 引入 |
| **flowx-studio**（本仓） | AI 可视化工作流平台（Web UI、AI 对话、节点注册中心、执行服务） |
| [flowx-pixelforge](https://github.com/LerkoX/flowx-pixelforge) | 推理服务（diffusers 真实推理引擎，ComfyUI 风格算子） |
| [flowx-pixelforge-nodes](https://github.com/LerkoX/flowx-pixelforge-nodes) | PixelForge 节点包单一事实源（节点包 + 算子族 + 共享镜像） |
| [flowx-vibe-coding](https://github.com/LerkoX/flowx-vibe-coding) | vibe coding 节点包与编排技能（流水线驱动 pi CLI 编码） |

## 快速开始

```bash
# 构建前端 + 拷贝进 go:embed 目录 + 编译单二进制
make build

# 启动服务（守护进程模式）
./flowx-studio server start
```

设计原则：

- **零人工配置**：通过自然语言对话完成实现与编排
- **单二进制部署**：前端经 `go:embed` 内嵌，一个二进制即完整平台
- **本地化优先**：数据存储本地 SQLite，支持离线运行
- **引擎复用**：最大化复用 FlowX DAG 引擎能力，不重复造轮子
- **多模型兼容**：支持 OpenAI、Anthropic、Ollama 等多种 AI 提供商

## 文档

完整技术设计文档见 [docs/README.md](docs/README.md)——架构、数据库、API、前端、
节点系统、运行时、安全等 12 章，及实现状态跟踪（[IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md)）。

## Contributing

欢迎提交 Pull Request。首次贡献请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)（含 CLA 签署说明）。

## License

本项目以 [GPL-3.0-or-later](LICENSE) 协议开源，商业许可见 [COMMERCIAL.md](COMMERCIAL.md)。
