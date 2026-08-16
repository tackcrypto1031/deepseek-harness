# Agent Note: 可切换的 Codex 与 API 模型路由

Status: implemented

[English](2026-08-16-switchable-codex-and-api-model-routing.md) | 中文

## 问题

[独立 Codex 主运行时](2026-08-16-codex-backed-primary-agent-runtime.md)会保留原生 Codex thread 上下文、工具与活动投影，但一个实时 Harness 会话只能绑定一个 `AgentFactory`。因此其运行时拥有的模型目录只能选择 Codex 模型。在该 factory 旁启用 DeepSeek 适配器只会让 DeepSeek 条目可见，Codex agent 仍然无法执行它们。

浏览器 Profile 需要在用户的 Codex 订阅与 API 模型之间进行真实的逐轮选择。两个切换方向都必须保留可见对话，而且 UI 不能声称已经切换提供方，却仍由先前引擎分派。

## 决策

`codex-web` Profile 使用 `@deepseek-ai/dsh-agent-loop` 作为唯一 Agent 实现，并把 `@deepseek-ai/dsh-llm-codex` 作为 `codex` 提供方，与 `@deepseek-ai/dsh-llm-deepseek` 和已配置的 pi-ai 提供方一起挂载。现有会话模型选择路径会验证并保存选定的提供方、模型与推理强度。下一次 agent loop 请求解析相应适配器；切换过程不需要客户端分支或替换 Agent。

```text
one Harness Session and transcript
              |
              v
       dsh-agent-loop
              |
       selected provider
          /        \
         v          v
 llm-codex       llm-deepseek / pi-ai
 subscription          API
```

Harness 会话日志是该 Profile 的上下文真源。DeepSeek 与其他 API 适配器接收普通的重建请求。Codex 调用会启动新的临时 app-server thread，并在一次原生 turn 中发送完整派生对话的文本表示。较早的用户与助手消息包含角色和模型来源；工具调用与结果会获得明确文本标签。图片会在原生分派前失败。

Codex 保留原生指令、skill（技能）、MCP 配置、沙箱和工具。适配器不会把 Harness 系统文本或 Harness 工具 schema 安装到原生 thread，并把完成的原生最终答案作为一个提供方无关的助手文本块返回。app-server 请求命令或文件审批、或者用户输入时，适配器通过活动 Harness agent（智能体）的交互服务路由请求。没有 Agent 的辅助调用会封闭失败其交互请求。

一个 Host 所有的 app-server 进程服务并发临时调用。`codex` 模型 id 是已安装 CLI（命令行界面）原生默认模型的稳定别名；`model/list` 提供可见的具体模型及支持的推理强度。Harness 不读取 ChatGPT 凭据，也不执行登录流程。设置与模型页面保持活动，因此 DeepSeek 凭据、端点及可选 API 提供方继续沿用既有配置行为。

需要原生持久 thread 连续性与产品活动投影、并愿意放弃跨提供方切换的部署，仍可使用独立 `@deepseek-ai/dsh-agent-codex` factory。`codex-web` 不会挂载它。

## 考虑过的替代方案

**通过独立 Codex AgentFactory 显示 API 模型。** 不采用，因为目录合并并不等于执行路由。除非替换实时 Agent 或让它掌握第二套 turn 引擎，否则选定的 DeepSeek 条目仍会到达 Codex 所有的 Agent。

**所选提供方改变时替换实时 Agent。** 不采用，因为独立 Codex 运行时与普通循环具有不同的上下文权威性。factory 切换无法把原生 Codex 压缩、工具状态和待处理交互无损搬入重建的 Harness 请求；反方向也无法把角色正确的 API 历史注入现有产品 thread。

**保留持久 Codex thread，并在切回时插入 API turn。** 不采用，因为 app-server 没有角色正确的历史导入操作。把合成文本记录作为用户 turn 发送会扭曲对话角色，也会消耗隐藏模型 turn。

**每个提供方使用不同会话。** 不采用，因为模型选择会暗中变成对话 fork，这不符合浏览器逐会话模型控制以及保留同一段可见聊天的要求。

## 验证

- 解析后的 `codex-web` 组合包含一个 `agent-loop`，以及活动的 `llm-codex`、`llm-deepseek`、设置和模型 UI 配置项。
- `session.models` 同时返回 DeepSeek 与 Codex 分组，包括 Codex 原生推理强度。
- 同一个实时会话接受 Codex 选择、完成真实订阅驱动的回答，然后通过同一 API 接受 DeepSeek 选择。
- 文本记录测试保留跨提供方消息顺序，并在产品分派前拒绝图片。
- 包类型检查、聚焦测试、文档同步、仓库 lint 与 diff 检查共同固定该集成。

## 后果

- **切换保留文本，而非产品私有状态。** 每个提供方都会看到 Harness 文本记录，但原生 Codex 压缩、推理、评注与工具历史不会作为私有 thread 状态跨调用保留。
- **Codex 请求会重新发送对话。** 新临时 thread 避免角色破坏和陈旧原生上下文，但放弃持久 thread 缓存连续性；对话增长时可能使用更多输入 token。
- **Codex 原生活动的 UI 细节减少。** 原生工具仍按 Codex 策略运行，交互请求仍会到达 Harness，但适配器只公开最终助手文本，不会把每个产品 item 投影成 Harness 工具卡。
- **提供方默认值仍由用户拥有。** 重启后，已保存的 DeepSeek 选择可能仍是当前值，即使 Profile 的部署后备值为 `codex`；模型选择器可以通过现有 Host 行为改变会话本地与已保存默认状态。
