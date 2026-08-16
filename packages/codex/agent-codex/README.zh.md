# `@deepseek-ai/dsh-agent-codex`

[English](README.md) | 中文

这是由官方 Codex app-server 与用户原生 Codex 登录状态驱动的 Harness 主 `AgentFactory`。一个 Host 拥有的 app-server 进程可服务多个 Agent；每个已发布的 Harness Session 只拥有一个持久 Codex thread。

## 运行时约定

创建流程会先启动非临时 Codex thread，再发布 Harness Agent，并追加一条 `codex/thread-linked` 事件。恢复使用最新链接并调用 `thread/resume`。缺少链接的持久会话只有在不存在 `turn/start` 时才能创建并记录初始 thread。如果 Codex 报告映射的轮次前 thread 没有 rollout，恢复会创建并追加一个替代候选；首次轮次开始时，最新的轮次前链接成为永久映射。对话已经开始的会话会明确失败，不会从 Harness 对话记录重建缺失的 Codex 上下文。未发布 thread 创建失败时，会在回滚过程中归档产品 thread。

每个被接纳的 Harness turn 只发送本轮新增文字。Codex 继续负责模型上下文、原生工具、skills、MCP 配置、sandbox 行为与 compaction；Harness Session 是确定性的 UI 与审计投影。助手最终文字、串流文字、推理摘要，以及 allowlist 内的命令、文件变更、MCP、动态工具、网页搜索与图片查看活动都使用既有 Session 事件；活动投影只记录产品事实，绝不会执行 Harness 工具。活动中的追加输入使用原生 `turn/steer`，取消使用 `turn/interrupt`。

命令与文件变更核准通过 `dsh-user-approval`；Codex 提问通过 `dsh-user-questions`。服务缺失、请求格式错误、要求以纯文字回答秘密问题，以及不支持的服务端请求都会封闭失败。适配器最多授予请求本身的 turn 范围权限，也不会保存 Codex 凭证。

## 模型选择

此 factory 通过 app-server `model/list` 实作与 provider 无关的 Agent 模型目录。Host 只能选择 Codex 公布的可见模型，以及该模型公布的推理强度。选择会在下一轮开始时快照，因此进行中的 turn 会保留原始模型来源。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `cwd` | 启动目录 | Session 未提供目录时使用的稳定 app-server 工作目录。 |
| `env` | `{}` | 通过受管子进程服务明确叠加的环境变量。 |
| `disposeGraceMs` | `3000` | 受管进程树各级终止动作之间的等待时间。 |

生产环境要求官方 `codex` 可执行文件位于 `PATH`，且原生 Codex home 已完成登录。此包不会安装 Codex、执行浏览器登录、读取 ChatGPT 凭证，也不会回退到 DeepSeek API。

## 模型体验

### 原生 Codex thread 输入

#### 模型会看到什么

每个 Harness turn 的 `turn/start` 只包含本轮新接纳的用户文字。较早对话、原生工具活动、产品 compaction、系统指令、skills 与 MCP 配置来自持久 Codex thread 和原生 Codex 安装；此包不会加入 Harness 系统提示词或 Harness 工具 schema。

#### Token 影响

Harness 直接输入只增加本轮用户文字。Codex 所有的历史、指令、工具 schema 与工具结果会产生由产品管理的 token 影响，且不会从 Harness Session 投影重建或计量。

#### KV Cache 影响

连续性跟随持久 Codex thread。切换模型或推理强度可能改变 provider 端复用；追加 Harness turn 不会把较早 Harness 对话记录重写进请求。

## 已知限制与延后工作

- **已开始的对话必须保留其 Codex thread** — 映射的 thread 缺失或不可用时会失败，不会悄悄以不完整上下文重新开始；只有从未开始的会话可以在恢复时建立或替换轮次前链接。
- **尚不支持 Harness Session fork** — 在 Codex 提供可保留产品上下文的原生 thread-fork 约定前，seeded creation 会被拒绝。
- **首版用户输入仅支持文字** — 接纳阶段会拒绝非文字 Harness 消息区块。
- **先支持本机单用户部署** — 安装、认证、订阅资格与 CLI 兼容性仍由部署方负责。
- **共享进程故障域** — app-server 意外退出会让所有活动操作失败；Host 重启后仍可恢复持久 thread。
