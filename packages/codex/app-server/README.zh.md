# `@deepseek-ai/dsh-codex-app-server`

[English](README.md) | 中文

这是官方 Codex app-server stdio 协议的已验证 JSON-RPC 客户端与持久进程 Host。它是由产品适配器共享的深层模块：小型接口公开 thread、turn、模型、通知与服务端请求操作，而分帧、请求关联、流失败、响应验证和进程树 teardown 留在模块内部。

客户端不选择产品策略、不持久化 thread 映射、不把 item 投影到 Harness 会话，也不批准请求。嵌入运行时可以直接提供流，也可以使用 `CodexAppServerHost`；后者按需启动一个受管原生进程，并让多个 thread 共享已初始化客户端。

## API

`CodexAppServerClient` 执行 `initialize`/`initialized`，启动和恢复 thread，启动、引导和中断 turn，归档未发布 thread，列出模型，分派通知，并安装一个服务端请求路由器。协议流或消费方处理器失败时，`failure` 会拒绝。`close()` 可重复调用，并拒绝尚未完成的操作。

`CodexAppServerHost` 拥有一个通过 `dsh-subprocess` 取得的进程。并发 `start()` 调用共享同一次初始化；`dispose()` 中止未发布启动、关闭协议、终止受管进程树，并等待完全退出。

公开类型刻意只包含当前 Harness 消费方使用的字段。支持其他产品字段或方法需要实际消费方与边界验证；生成的上游协议 JSON 不会作为持久 Harness 约定重新导出。

## 模型体验

无，因为此包只适配产品协议，本身不贡献模型可见提示词或工具 schema。

#### KV Cache 影响

无直接影响；嵌入的 Codex 运行时决定 thread 连续性和模型请求。

## 已知限制与延后工作

- **固定的协议子集** — 客户端验证当前消费方使用的 app-server 方法，并让未知服务端请求通过嵌入路由器失败；兼容新的 Codex CLI 基线需要更新约定测试与真实产品测试。
- **仅支持 stdio** — 未公开 WebSocket 与 daemon proxy 传输，因为首个消费方拥有一个本地受管进程。
- **不会自动重启** — 意外进程退出会让共享 Host 失败；嵌入的 Agent 运行时负责决定何时通过替代 Host 恢复持久 thread。
