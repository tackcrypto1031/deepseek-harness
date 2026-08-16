# `@deepseek-ai/dsh-codex-web`

[English](README.md) | 中文

这是支持逐 Session 切换 Codex 订阅与 API 模型的可选浏览器 Profile 层。它叠加在 [`dsh-base`](../base/README.md) 与 [`dsh-web-app`](../web-app/README.md) 之后，保留 Host、Session、持久化、核准、提问、浏览器、设置与普通 agent loop 行为，并在 DeepSeek 与已配置 pi-ai adapter 旁添加 [`dsh-llm-codex`](../../codex/llm-codex/README.md)。

部署后备值是原生 Codex 默认模型。用户设置保持活动，因此已保存的提供方选择可以覆盖该后备值，模型页面也可以配置 DeepSeek 或可选 API 提供方。普通 Session 模型选择 API 会把所选提供方应用到下一轮。

使用 `codex-web` Profile 前，官方 `codex` 可执行文件必须已安装、位于 `PATH`，并完成认证。DeepSeek 调用使用现有凭据与设置服务；Codex 调用不会从 Harness 读取 ChatGPT 凭据。

## 模型体验

间接影响，来自选定的 LLM adapter。Codex 通过 `dsh-llm-codex` 接收完整 transcript；API 提供方保留普通 Harness 请求与工具行为。

#### KV Cache 影响

Codex 调用使用新的临时 thread 并重新发送 transcript；API 提供方缓存行为仍由 adapter 管理。

## 已知限制与延后工作

- **仅供主动选择** — 既有 `web` Profile 保持不变。
- **必须具备原生 Codex** — 安装、认证、订阅资格与受支持 CLI 兼容性由部署方负责。
- **Codex 文本级连续性** — 切换会保留 Harness transcript，而不是 Codex thread 私有 compaction、commentary、reasoning 或工具历史。
- **提供方凭据保持分离** — DeepSeek 与其他 API 凭据使用 Harness 设置；Codex 认证仍由已安装 CLI 原生管理。
