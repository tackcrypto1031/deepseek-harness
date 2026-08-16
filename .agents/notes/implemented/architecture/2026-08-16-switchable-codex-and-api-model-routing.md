# Agent Note: Switchable Codex and API model routing

Status: implemented

English | [中文](2026-08-16-switchable-codex-and-api-model-routing.zh.md)

## Problem

The [dedicated Codex primary runtime](2026-08-16-codex-backed-primary-agent-runtime.md) preserves native Codex thread context, tools, and activity projection, but one live Harness Session is bound to one `AgentFactory`. Its runtime-owned model directory can therefore select only Codex models. Enabling the DeepSeek adapter beside that factory would make DeepSeek rows visible without giving the Codex Agent a way to execute them.

The browser Profile needs a real per-turn choice between a user's Codex subscription and API-backed models. Both directions must retain the visible conversation, and the UI must not claim a provider switch that still dispatches through the previous engine.

## Decision

The `codex-web` Profile uses `@deepseek-ai/dsh-agent-loop` as its single Agent implementation and mounts `@deepseek-ai/dsh-llm-codex` as the `codex` provider beside `@deepseek-ai/dsh-llm-deepseek` and configured pi-ai providers. The existing Session model-selection path validates and stores the selected provider, model, and reasoning effort. The next Agent-loop request resolves the corresponding adapter; no client branch or Agent replacement participates in switching.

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

The Harness Session log is the context source of truth for this Profile. DeepSeek and other API adapters receive the ordinary reconstructed request. A Codex call starts a fresh ephemeral app-server thread and sends a text rendering of the complete derived conversation in one native turn. Earlier user and assistant messages include their roles and model provenance; tool calls and results receive explicit textual labels. Images fail before native dispatch.

Codex retains its native instructions, skills, MCP configuration, sandbox, and tools. The adapter does not install Harness system text or Harness tool schemas into the native thread, and it returns the completed native final answer as one provider-neutral assistant text block. When app-server requests command or file approval or user input, the adapter routes the request through the active Harness Agent's interaction services. Auxiliary calls without an Agent fail interactive requests closed.

One Host-owned app-server process serves concurrent ephemeral calls. The `codex` model id is a stable alias for the installed CLI's native default; `model/list` supplies the visible concrete models and supported reasoning efforts. Harness reads no ChatGPT credential and performs no login flow. Settings and the Models page remain active so DeepSeek credentials, endpoints, and optional API providers keep their existing configuration behavior.

The dedicated `@deepseek-ai/dsh-agent-codex` factory remains available for deployments that choose native persistent-thread continuity and product activity projection over cross-provider switching. It is not mounted by `codex-web`.

## Alternatives considered

**Show API models through the dedicated Codex AgentFactory.** Rejected because catalog union is not execution routing. A selected DeepSeek row would still reach a Codex-owned Agent unless the live Agent were replaced or learned a second turn engine.

**Replace the live Agent when the selected provider changes.** Rejected because the dedicated Codex runtime and ordinary loop have different context authorities. A factory swap cannot losslessly move native Codex compaction, tool state, and pending interaction into the reconstructed Harness request, and the inverse cannot inject role-correct API history into an existing product thread.

**Keep a persistent Codex thread and insert API turns when switching back.** Rejected because app-server exposes no role-correct history-import operation. Sending synthetic transcript updates as user turns would distort conversation roles and consume hidden model turns.

**Use separate Sessions for each provider.** Rejected because model selection would silently become conversation forking, contrary to the browser's per-Session model control and the requirement to keep one visible chat.

## Verification

- The resolved `codex-web` composition contains one `agent-loop` plus active `llm-codex`, `llm-deepseek`, settings, and Models UI entries.
- `session.models` returns both DeepSeek and Codex groups, including Codex-native reasoning efforts.
- One live Session accepts a Codex selection, completes a real subscription-backed answer, and then accepts a DeepSeek selection through the same API.
- Transcript tests preserve cross-provider message order and reject images before product dispatch.
- Package typechecks, focused tests, documentation synchronization, repository lint, and diff checks pin the integration.

## Consequences

- **Switching preserves text, not product-private state.** Every provider sees the Harness transcript, while native Codex compaction, reasoning, commentary, and tool history do not survive as private thread state across calls.
- **Codex requests resend the conversation.** Fresh ephemeral threads avoid role corruption and stale native context, but they give up persistent-thread cache continuity and may use more input tokens as a conversation grows.
- **Codex-native activity has reduced UI detail.** Native tools still run under Codex policy and interactive requests still reach Harness, but the adapter exposes only the final assistant text rather than projecting every product item into Harness tool cards.
- **Provider defaults remain user-owned.** A saved DeepSeek selection may remain current after restart even though the Profile's deployment fallback is `codex`; the model picker can change either Session-local and saved default state through the existing Host behavior.
