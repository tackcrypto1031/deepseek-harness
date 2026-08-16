# `@deepseek-ai/dsh-llm-codex`

[English](README.md) | 中文

这是一个由官方 Codex app-server 和用户现有 Codex 登录驱动、按提供方路由的 LLM（大语言模型）适配器。它会在 API 模型提供方旁注册 `codex`，因此普通 Harness agent loop（智能体循环）可以在轮次之间更换提供方，而不替换会话或 transcript（文本记录）。

每次 Codex 调用都会启动一个临时原生 thread，并发送完整 Harness 对话的文本表示。因此 Harness 会话是 `codex` 与 API 模型之间的上下文真源。Codex 保留原生指令、skill（技能）、MCP 配置、沙箱和工具；Harness 系统文本与工具 schema 不会安装到原生 thread。调用属于某个会话时，命令与文件审批以及用户问题仍通过活动 Harness agent 路由。

`codex` 模型 id 表示“使用已安装 Codex CLI（命令行界面）的默认模型”。可见原生模型及其推理强度来自 `model/list`。此包不会读取 ChatGPT 凭据，也不会执行登录流程。

## 配置

`cwd` 选择原生工作目录的后备值，`env` 叠加显式子进程环境值，`disposeGraceMs` 控制受管进程树关闭。会话工作区会覆盖其调用的后备值。

## 模型体验

### Codex 请求文本记录

#### 模型看到的内容

`codex` 提供方会收到包装后的完整文本记录，其中要求回答最新用户请求，并保留原生 Codex 指令的权威性。图片块会在原生分派前被拒绝。Codex 原生工具活动不会转换成 Harness 工具调用块；适配器以一个助手文本块返回最终答案。

#### Token 影响

每个请求都会包含完整 Harness 文本记录。因此请求会随对话增长，而 Harness 文本记录只会追加已完成的 Codex 答案。

#### KV Cache 影响

每次调用都使用新的临时 thread 并重新发送完整文本记录，因此不承诺提供方侧的 thread 缓存连续性。切换提供方通过 Harness 文本记录保留对话语义，而不依赖产品私有 thread。

## 已知限制与延后工作

- **仅文本记录** — 图片输入会被拒绝；其他模型接收文本记录时，不会回放提供方私有推理或工具活动。
- **最终答案流** — 适配器把完成的最终答案作为一个文本增量发出；实时 Codex 评注与 item 进度仍是原生协议细节。
- **每次调用使用新原生 thread** — 模型切换后保留文本连续性，但不保留产品私有压缩和 thread 本地工具历史。
