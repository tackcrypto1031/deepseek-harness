# Agent Note: Codex-backed primary agent runtime

Status: implemented

English | [中文](2026-08-16-codex-backed-primary-agent-runtime.zh.md)

## Problem

DeepSeek Harness currently drives a primary conversation through `@deepseek-ai/dsh-agent-loop`, which selects an LLM through `ctx.llm` and reconstructs every future model request from the Harness Session log. That path cannot consume a user's ChatGPT-backed Codex subscription: the current LLM adapter deliberately excludes the OAuth-only `openai-codex` provider, and treating Codex as a text-completion endpoint would discard the native Codex agent loop, tools, approvals, persisted threads, and streamed item protocol.

The shipped `@deepseek-ai/dsh-subagent-codex` integration does use `codex app-server --stdio`, but it owns a different product contract: one fresh process, one ephemeral thread, one self-contained task, unattended rejection of interaction, and one final answer. Its [provider decision](../feature/2026-08-04-claude-code-and-codex-subagent-backends.md) explicitly defers continuation, progress, product sessions, and human interaction. Reusing that provider as the primary conversation would erase the Harness session lifecycle and would pay process startup for every turn.

The primary conversation therefore needs a separate runtime that preserves the existing Host, Session, browser, and persistence surfaces while delegating model context and agent execution to the official Codex product. The contract must state which system is authoritative, how one Harness Session maps to one Codex thread, how approvals and cancellation cross the boundary, and how a Codex-only composition proves it performs no DeepSeek API call.

## Decision

The dedicated `@deepseek-ai/dsh-agent-codex` runtime remains available for compositions that require product-thread authority. The `codex-web` browser Profile instead follows the later [switchable provider routing decision](2026-08-16-switchable-codex-and-api-model-routing.md), because that Profile requires one conversation to move between Codex and API-backed models.

### One swappable primary-agent implementation

`@deepseek-ai/dsh-agent` and its existing `AgentFactory` remain the Interface used by Host consumers. `@deepseek-ai/dsh-agent-codex` is a second Implementation beside `@deepseek-ai/dsh-agent-loop`; the Codex Implementation registers through `ctx.agents.setFactory` and does not import or wrap the concrete Harness loop. A composition loads exactly one primary `AgentFactory`.

`@deepseek-ai/dsh-codex-app-server` is the deep protocol Module. Its small public Interface starts and resumes threads, starts, steers, and interrupts turns, subscribes to typed product events, answers server requests, and disposes the shared process. JSON-RPC framing, protocol validation, request correlation, process failure, and compatibility handling remain private to the Module. Both the primary runtime and the existing one-shot subagent provider use this Module through separate adapters without sharing their higher-level lifecycle or policy.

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

The production gateway owns one native app-server process per loaded Host composition, not one process per session or turn. It initializes once, multiplexes many thread and turn ids, and terminates the complete managed process tree when its owning Cordis fiber unloads. A protocol fake implements the same Interface for deterministic tests; tests exercise the primary runtime through the Interface rather than reaching into JSON-RPC internals.

### Session and thread authority

One Harness Session id maps to exactly one non-ephemeral Codex thread id. The Harness Session log remains the durable UI, audit, lifecycle, and recovery projection consumed by existing Host and browser surfaces. The Codex thread is the sole source of truth for the model context used by future Codex turns, including Codex-native compaction and tool history. The Codex runtime never reconstructs a product thread by replaying Harness assistant, command, or tool events into a new thread.

This is a scoped exception to the [session-persistence decision](2026-06-14-session-persistence.md), whose ordinary `dsh-agent-loop` path continues to derive model history from the complete Harness log. The exception is required because a Harness projection cannot losslessly reproduce Codex-native reasoning, compaction, tool state, or protocol items. The [microkernel decision](2026-06-11-microkernel-event-taxonomy.md) remains active: `AgentFactory` is the Seam and the Codex runtime is the second concrete loop implementation that proves it is swappable.

The runtime appends an allowlisted `codex/thread-linked` Session event after Codex creates a non-ephemeral thread and before the unpublished Agent is committed. Its data contains the Codex thread id and the smallest protocol compatibility marker required for resume. A Session may append another candidate before its first turn when Codex reports that the prior thread has no rollout; the latest pre-turn link becomes authoritative when `turn/start` appears, and links after that point are invalid. Link data contains no credential, environment value, prompt, raw upstream payload, or mutable product snapshot. Codex item projections use repository-owned event shapes with explicit fields; arbitrary upstream JSON never enters the durable event vocabulary.

Creation is transactional. The runtime creates the Harness Session and unpublished Agent, starts or acquires the shared gateway, creates the Codex thread with the validated Session cwd, appends the link event, completes caller setup, and then publishes through the normal factory boundary. If any later unpublished step fails, it rolls back the Harness objects and best-effort archives the newly created Codex thread so that a failed publication does not leave a usable hidden conversation.

Resume loads the exact Harness Session through the existing persistence boundary and calls `thread/resume` with its latest valid link before publishing the Agent. A persisted Session with no link may transactionally create and append its initial link only when no `turn/start` exists, because no model conversation can be lost. The same blank-only rule replaces a linked thread when native resume reports that its first rollout was never materialized; setup failure archives the unpublished replacement. Missing links after a turn, links appended after a turn, and unavailable materialized threads fail loudly. The runtime does not start a replacement thread for a conversation because doing so would present incomplete model context as a continuation. Forking an existing Harness Session is unsupported in the first Codex-backed release because a copied Harness event prefix is not a copied Codex thread; the factory rejects a non-empty `seed` until a native thread-fork contract exists.

### Turns, streaming, and interaction

For each admitted Harness user turn, the runtime sends only the newly admitted user input to `turn/start`; the Codex thread already owns prior model context. It maps allowlisted app-server notifications to ordinary Harness surface events: user input, final assistant text, reasoning summaries, command execution, file changes, MCP calls, dynamic tool calls, web searches, image views, turn boundaries, and explicit errors. Commentary is deliberately not merged into the final assistant answer. Existing browser consumers continue to render from the Harness Session rather than reading the app-server directly.

The runtime serializes active turns per Agent and routes queued Harness input through the existing inbox contract. Steering during an active turn uses `turn/steer` when Codex accepts it; cancellation sends `turn/interrupt` and promptly settles the local Harness turn as aborted. Disposal detaches the thread subscription and releases the shared gateway reference. Host teardown additionally proves complete app-server process-tree quiescence.

Codex server requests are adapters over existing Harness interaction services. Command and file-change approvals use `ctx.approval`; user-input requests use `ctx.userQuestions`. The first release supports allow-once, reject, and cancel outcomes and never grants broader persistent permissions than the Harness interaction result authorizes. An unsupported or malformed request fails the active turn instead of waiting invisibly or selecting an approval on the user's behalf.

### Model and tool control

The Codex runtime does not mount Harness model-facing tools, Harness system-prompt assembly, `ctx.llm`, Harness compaction, or LLM-generated session titles into Codex turns. Codex owns its native tools, skills, MCP configuration, sandbox, approval policy, model selection, login, and ChatGPT subscription state. Harness remains responsible for displaying product activity and mediating interaction requests that the app-server sends to the embedding Host.

Agent model selection gains a provider-neutral route so the Host can ask the active `AgentFactory` for selectable models and can pass a selected model plus supported reasoning effort at creation or update time. The ordinary loop adapts that route to `ctx.llm`; the Codex runtime adapts it to app-server model discovery and Codex turn or thread configuration. UI and API consumers do not branch on Codex protocol fields.

### Composition and compatibility

A composition may load this Codex AgentFactory instead of `@deepseek-ai/dsh-agent-loop` when native product-thread continuity is more important than cross-provider switching. The `codex-web` Profile does not select this factory; it keeps the ordinary loop and mounts `@deepseek-ai/dsh-llm-codex` beside API adapters. The existing default Profile remains unchanged.

The first supported deployment is a local, single-user Host with the official `codex` executable on `PATH` and an already authenticated native Codex home. Harness neither reads nor stores ChatGPT credentials and does not implement browser login. App-server stdio is the stable transport; experimental WebSocket transport is out of scope. Protocol compatibility is pinned by contract tests and a real-product lane against the supported Codex CLI baseline, while malformed recognized frames and unknown server requests fail closed.

The dedicated-runtime acceptance lane supplies no DeepSeek key, completes a multi-turn conversation through a real ChatGPT-authenticated Codex app-server, and resumes it after a Host restart. Deterministic protocol tests exercise cancellation, approval, questions, model selection, activity projection, shared-process behavior, and failure paths.

## Alternatives considered

**Expose Codex as an ordinary `ctx.llm` adapter.** Rejected because Codex app-server is already an agent runtime, not a stateless text-generation provider. Stacking `dsh-agent-loop` above it would create two owners for history, tools, compaction, approvals, cancellation, and finish semantics, while the current adapter boundary does not represent persisted product threads or server requests.

**Promote `dsh-subagent-codex` directly into the primary conversation.** Rejected because its one-shot, ephemeral, unattended contract is intentionally correct for delegation and intentionally lacks continuation, progress, product-session persistence, and interactive approval. It remains a sibling consumer of any extracted protocol Module.

**Start one app-server process per turn or per Harness Session.** Rejected because process-per-turn destroys native continuity and process-per-session multiplies idle process and teardown cost. One Host-owned process already multiplexes independent persisted threads and gives one lifecycle owner for crash detection and restart.

**Rebuild a missing Codex thread from the Harness Session log.** Rejected because the projection omits product-private context and cannot reproduce native compaction, reasoning, tool execution state, or configuration. Failing explicitly preserves honesty; native export, fork, or migration can be designed later if Codex exposes a sufficient contract.

**Replace the existing Web Profile immediately.** Rejected because the new runtime changes authority and interaction semantics. An opt-in composition provides a narrow acceptance surface and preserves every current DeepSeek path until the Codex route proves parity.

## Verification

- The Codex AgentFactory is covered for first text, steering, cancellation, approval, questions, model selection, activity projection, exact resume, and multi-session process sharing without importing `dsh-agent-loop` or calling `ctx.llm`.
- Every published Codex-backed Session contains exactly one valid `codex/thread-linked` event, and missing or unavailable product threads fail loudly.
- Browser and API model controls use the provider-neutral AgentFactory contract and accept only models and reasoning efforts reported by Codex.
- A dedicated Codex composition boots without a DeepSeek API key; the switchable `codex-web` composition is verified by its owning decision.
- Windows real-product acceptance completed consecutive turns through the ChatGPT-authenticated Codex CLI and recovered the same remembered value after a Host restart.

## Consequences

- **Two durable histories can diverge.** The ownership split is explicit: Codex owns future model context and Harness owns display and audit projection. A projection failure fails the turn instead of continuing an invisible product history, and resume validates the durable link before publication.
- **App-server protocol drift can break the embedding.** The gateway validates only recognized allowlisted shapes, pins a supported real-product baseline, and fails closed on unknown server requests. Compatibility changes stay inside the deep protocol Module.
- **One shared process is a failure domain for several sessions.** Process exit fails every active operation explicitly, invalidates live handles, and permits one coordinated restart; persisted threads remain independently resumable after the gateway returns.
- **Native Codex tools can change the workspace.** The app-server remains subject to native sandbox and approval policy, Harness never widens a requested permission, and allowlisted native activity is projected into existing reasoning and tool-card events. A deployment selects this factory explicitly.
- **Subscription availability is deployment-dependent.** The Profile requires a locally installed and authenticated official Codex CLI. Harness stores no credential and reports native authentication or entitlement failure directly rather than falling back to DeepSeek.
