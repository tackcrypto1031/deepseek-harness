# Agent Note：Codex 支持的主 Agent 运行时

Status: implemented

[English](2026-08-16-codex-backed-primary-agent-runtime.md) | 中文

## 问题

DeepSeek Harness 目前通过 `@deepseek-ai/dsh-agent-loop` 驱动主会话；该实现从 `ctx.llm` 选择模型，并根据 Harness 会话日志重建每一次后续模型请求。这条路径无法使用用户的 ChatGPT Codex 订阅：当前 LLM 适配器刻意排除了仅支持 OAuth 的 `openai-codex` 提供方，而且把 Codex 当作文本补全端点会丢失 Codex 原生 Agent 循环、工具、审批、持久化 thread 和流式 item 协议。

已交付的 `@deepseek-ai/dsh-subagent-codex` 集成确实使用 `codex app-server --stdio`，但它拥有另一套产品约定：每次启动一个新进程、一个临时 thread、一个自包含任务、无人值守地拒绝交互，最后只返回一个答案。它的[提供方决策](../feature/2026-08-04-claude-code-and-codex-subagent-backends.md)明确推迟了延续、进度、产品会话和人工交互。把这个提供方直接复用为主会话会抹掉 Harness 会话生命周期，也会让每一轮都承担进程启动成本。

因此，主会话需要一套独立运行时：保留现有 Host、会话、浏览器和持久化表面，同时把模型上下文和 Agent 执行交给官方 Codex 产品。约定必须说明哪个系统拥有权威状态、一个 Harness 会话如何对应一个 Codex thread、审批和取消如何跨越边界，以及 Codex-only 组合怎样证明没有调用 DeepSeek API。

## 决策

需要产品 thread 权威性的组合仍可使用独立 `@deepseek-ai/dsh-agent-codex` 运行时。`codex-web` 浏览器 Profile 改为遵循后续的[可切换提供方路由决策](2026-08-16-switchable-codex-and-api-model-routing.md)，因为该 Profile 要求同一段对话能够在 Codex 与 API 模型之间移动。

### 一个可替换的主 Agent 实现

保留 `@deepseek-ai/dsh-agent` 及现有 `AgentFactory`，作为 Host 消费方使用的接口。`@deepseek-ai/dsh-agent-codex` 是与 `@deepseek-ai/dsh-agent-loop` 并列的第二个实现；Codex 实现通过 `ctx.agents.setFactory` 注册，不导入也不包装具体的 Harness 循环。一个组合只加载一个主 `AgentFactory`。

`@deepseek-ai/dsh-codex-app-server` 是深层协议模块。它的小型公开接口负责启动和恢复 thread、启动、引导和中断 turn、订阅有类型的产品事件、回答服务端请求，并释放共享进程。JSON-RPC 分帧、协议验证、请求关联、进程失败和兼容性处理都留在模块内部。主运行时与现有 one-shot 子 Agent 提供方通过各自的适配器使用此模块，但不共享上层生命周期或策略。

```text
browser / API Host
        |
        v
ctx.agents (AgentFactory Interface)
        |
        v
dsh-agent-codex (primary Agent implementation)
        |
        v
dsh-codex-app-server (process and JSON-RPC gateway)
        |
        v
one native `codex app-server --stdio` process, many persisted Codex threads
```

生产网关由每个已加载的 Host 组合持有一个原生 app-server 进程，而不是每个会话或每轮一个进程。它只初始化一次，多路复用多个 thread 和 turn id，并在所属 Cordis fiber 卸载时终止完整的受管进程树。协议 fake 实现同一个接口，供确定性测试使用；测试通过接口验证主运行时，而不进入 JSON-RPC 内部细节。

### 会话与 thread 的权威边界

一个 Harness 会话 id 精确对应一个非临时 Codex thread id。Harness 会话日志继续作为现有 Host 和浏览器表面使用的持久化 UI、审计、生命周期与恢复投影。Codex thread 是后续 Codex turn 所用模型上下文的唯一真源，包括 Codex 原生压缩与工具历史。Codex 运行时绝不通过把 Harness 的 assistant、命令或工具事件回放到新 thread 来重建产品 thread。

这是对[会话持久化决策](2026-06-14-session-persistence.md)的有限例外；普通 `dsh-agent-loop` 路径仍然从完整 Harness 日志派生模型历史。这个例外不可避免，因为 Harness 投影无法无损复现 Codex 原生推理、压缩、工具状态或协议 item。[微内核决策](2026-06-11-microkernel-event-taxonomy.md)继续有效：`AgentFactory` 是 Seam，Codex 运行时是第二个具体循环实现，并以此证明可替换性。

Codex 创建非临时 thread 后、未发布 Agent 提交前，运行时追加一个白名单内的 `codex/thread-linked` 会话事件。其数据只包含 Codex thread id，以及恢复所需的最小协议兼容性标记。如果 Codex 报告先前 thread 没有 rollout，会话可在首次轮次前追加另一个候选；`turn/start` 出现时，最新的轮次前链接成为权威映射，此后追加的链接无效。链接数据不包含凭证、环境值、提示词、原始上游载荷或可变产品快照。Codex item 投影使用仓库自己拥有、字段明确的事件形状；任意上游 JSON 不得进入持久事件词汇。

创建过程是事务性的。运行时创建 Harness 会话和未发布 Agent，启动或取得共享网关，使用已验证的会话 cwd 创建 Codex thread，追加链接事件，完成调用方 setup，然后通过正常 factory 边界发布。若后续任何未发布步骤失败，它会回滚 Harness 对象，并尽力归档新建的 Codex thread，避免发布失败后留下仍可使用的隐藏会话。

恢复过程通过现有持久化边界加载精确的 Harness 会话，并在发布 Agent 前用最新的有效链接调用 `thread/resume`。缺少链接的持久会话只有在不存在 `turn/start` 时才能事务性地创建并追加初始链接，因为此时不会丢失模型对话。如果原生恢复报告映射 thread 的首次 rollout 从未物化，同一条仅限空白会话的规则会替换该 thread；setup 失败会归档未发布的替代 thread。轮次开始后缺少链接、轮次后追加链接或已物化的 thread 不可用时都会明确失败。运行时不会为已有对话新建替代 thread，因为那会把不完整的模型上下文伪装为延续。首个 Codex 主运行时版本不支持 fork 现有 Harness 会话，因为复制 Harness 事件前缀并不等于复制 Codex thread；在原生 thread fork 约定出现前，factory 会拒绝非空 `seed`。

### turn、流式输出与交互

每个获准进入的 Harness 用户 turn 只把新输入发送给 `turn/start`；既往模型上下文已经由 Codex thread 持有。运行时把白名单内的 app-server 通知映射为普通 Harness 表面事件：用户输入、assistant 最终文本、推理摘要、命令执行、文件变更、MCP 调用、动态工具调用、网页搜索、图片查看、turn 边界和明确错误。commentary 不会合并进最终助手答案。现有浏览器消费方继续从 Harness 会话渲染，而不直接读取 app-server。

运行时对每个 Agent 串行化活跃 turn，并通过现有 inbox 约定路由排队中的 Harness 输入。活跃 turn 中的引导在 Codex 接受时使用 `turn/steer`；取消会发送 `turn/interrupt`，并立即把本地 Harness turn 结算为 aborted。释放会解除 thread 订阅并释放共享网关引用。Host teardown 还会证明整个 app-server 进程树完全停稳。

Codex 服务端请求通过适配器接入现有 Harness 交互服务。命令与文件变更审批使用 `ctx.approval`；用户输入请求使用 `ctx.userQuestions`。首个版本支持单次允许、拒绝和取消，而且绝不授予超出 Harness 交互结果所授权范围的持久权限。不支持或格式错误的请求会让活跃 turn 失败，而不是不可见地等待，或替用户选择批准。

### 模型与工具控制

Codex 运行时不会把 Harness 面向模型的工具、Harness 系统提示词组装、`ctx.llm`、Harness 压缩或 LLM 会话标题生成器挂载到 Codex turn。Codex 拥有其原生工具、skills、MCP 配置、沙箱、审批策略、模型选择、登录和 ChatGPT 订阅状态。Harness 负责展示产品活动，并代理 app-server 发给嵌入 Host 的交互请求。

Agent 模型选择新增提供方无关路由，使 Host 能够向活跃 `AgentFactory` 查询可选模型，并在创建或更新时传入所选模型及其支持的推理强度。普通循环把这条路由适配到 `ctx.llm`；Codex 运行时把它适配到 app-server 模型发现及 Codex turn 或 thread 配置。UI 和 API 消费方不根据 Codex 协议字段分支。

### 组合与兼容性

当原生产品 thread 连续性比跨提供方切换更重要时，组合可以加载这个 Codex AgentFactory 来替代 `@deepseek-ai/dsh-agent-loop`。`codex-web` Profile 不选择该 factory；它保留普通循环，并在 API 适配器旁挂载 `@deepseek-ai/dsh-llm-codex`。现有默认 Profile 保持不变。

首个支持的部署环境是本地单用户 Host，官方 `codex` 可执行文件已在 `PATH`，原生 Codex home 也已完成登录。Harness 不读取或保存 ChatGPT 凭证，也不实现浏览器登录。app-server stdio 是稳定传输；实验性的 WebSocket 传输不在范围内。协议兼容性由约定测试与针对受支持 Codex CLI 基线的真实产品测试固定；已识别但格式错误的帧和未知服务端请求快速失败。

独立运行时验收任务不提供 DeepSeek key；它通过真实、使用 ChatGPT 登录的 Codex app-server 完成多轮会话，并在 Host 重启后恢复。确定性协议测试覆盖取消、审批、提问、模型选择、活动投影、共享进程行为与失败路径。

## 考虑过的替代方案

**把 Codex 暴露为普通 `ctx.llm` 适配器。** 不采用，因为 Codex app-server 本身已经是 Agent 运行时，不是无状态文本生成提供方。在它上面叠加 `dsh-agent-loop` 会让历史、工具、压缩、审批、取消和结束语义各有两个所有者，而现有适配器边界无法表达持久化产品 thread 或服务端请求。

**直接把 `dsh-subagent-codex` 提升为主会话。** 不采用，因为它的 one-shot、临时、无人值守约定对委派任务是刻意正确的，也刻意缺少延续、进度、产品会话持久化与交互审批。它会继续作为任何抽取后协议模块的同级消费方。

**每个 turn 或每个 Harness 会话启动一个 app-server。** 不采用，因为每 turn 一个进程会破坏原生连续性，每会话一个进程会放大空闲进程和 teardown 成本。一个 Host 所有的进程已经能多路复用互相独立的持久 thread，也能让崩溃侦测和重启只有一个生命周期所有者。

**根据 Harness 会话日志重建缺失的 Codex thread。** 不采用，因为投影省略了产品私有上下文，无法复现原生压缩、推理、工具执行状态或配置。明确失败更诚实；若未来 Codex 提供充分约定，再设计原生导出、fork 或迁移。

**立即替换现有 Web Profile。** 不采用，因为新运行时改变了权威状态和交互语义。可选组合提供窄小验收面，并在 Codex 路线证明等价能力前保留所有现有 DeepSeek 路径。

## 验证

- Codex AgentFactory 已覆盖首次文本、引导、取消、审批、提问、模型选择、活动投影、精确恢复与多会话共享进程，而且不导入 `dsh-agent-loop`，也不调用 `ctx.llm`。
- 每个已发布的 Codex 会话恰好包含一个有效 `codex/thread-linked` 事件；缺少链接或产品 thread 不可用时会明确失败。
- 浏览器与 API 模型控制使用提供方无关的 AgentFactory 约定，只接受 Codex 报告支持的模型与推理强度。
- 独立 Codex 组合无需 DeepSeek API key 即可启动；可切换的 `codex-web` 组合由其所属决策验证。
- Windows 真实产品验收已通过使用 ChatGPT 登录的 Codex CLI 完成连续对话，并在 Host 重启后恢复同一个记忆值。

## 后果

- **两份持久历史可能分歧。** 所有权划分明确：Codex 拥有后续模型上下文，Harness 拥有展示与审计投影。投影失败会让 turn 失败，而不是继续不可见的产品历史；恢复会在发布前验证持久链接。
- **app-server 协议漂移可能破坏嵌入。** 网关只验证已识别的白名单形状，固定受支持的真实产品基线，并对未知服务端请求快速失败。兼容性变化留在深层协议模块内部。
- **一个共享进程会成为多个会话的共同故障域。** 进程退出会明确终止所有活跃操作、使实时句柄失效，并允许一次协调重启；持久 thread 在网关恢复后仍可分别恢复。
- **Codex 原生工具可能修改 workspace。** app-server 仍受原生沙箱和审批策略约束，Harness 绝不扩大请求的权限；白名单内的原生活动会投影到现有 reasoning 与工具卡事件。部署必须显式选择这个 factory。
- **订阅可用性取决于部署环境。** Profile 要求本机已安装并登录官方 Codex CLI。Harness 不保存凭证，并直接报告原生认证或权益失败，而不是回退到 DeepSeek。
