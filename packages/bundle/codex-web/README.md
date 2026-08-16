# `@deepseek-ai/dsh-codex-web`

English | [中文](README.zh.md)

Opt-in browser profile layer with per-Session switching between a Codex subscription and API-backed models. It rides after [`dsh-base`](../base/README.md) and [`dsh-web-app`](../web-app/README.md), keeps their Host, Session, persistence, approval, question, browser, settings, and ordinary Agent-loop behavior, and adds [`dsh-llm-codex`](../../codex/llm-codex/README.md) beside the DeepSeek and configured pi-ai adapters.

The deployment fallback is the native Codex default model. User settings remain active, so a saved provider selection can override that fallback and the Models page can configure DeepSeek or optional API providers. The ordinary Session model-selection API applies the chosen provider to the next turn.

Use the `codex-web` profile with the official `codex` executable already installed, on `PATH`, and authenticated. DeepSeek calls use the existing credential and settings services; Codex calls read no ChatGPT credential from Harness.

## Model Experience

Indirectly, through the selected LLM adapter. Codex receives the complete text transcript through `dsh-llm-codex`; API providers retain the ordinary Harness request and tool behavior.

#### KV Cache effect

Codex calls use fresh ephemeral threads and resend the text transcript; API-provider cache behavior remains adapter-owned.

## Known Limitations and Deferred Work

- **Opt-in only** — the existing `web` profile remains unchanged.
- **Native Codex prerequisite** — installation, authentication, subscription entitlement, and supported CLI compatibility are deployment responsibilities.
- **Text-level Codex continuity** — switching preserves the Harness transcript, not native Codex thread-private compaction, commentary, reasoning, or tool history.
- **Provider credentials stay separate** — DeepSeek and other API credentials use Harness settings; Codex authentication remains native to the installed CLI.
