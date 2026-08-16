# `@deepseek-ai/dsh-agent-codex`

English | [中文](README.zh.md)

Primary Harness `AgentFactory` backed by the official Codex app-server and the user's native Codex login. One Host-owned app-server process serves many Agents; each published Harness Session owns exactly one persistent Codex thread.

## Runtime contract

Creation starts a non-ephemeral Codex thread before publishing the Harness Agent and appends one `codex/thread-linked` event. Resume uses the latest link and calls `thread/resume`. A persisted Session with no link may create and record its initial thread only while no `turn/start` exists. If Codex reports that a linked pre-turn thread has no rollout, resume creates and appends a replacement candidate; the latest pre-turn link becomes permanent when the first turn starts. A Session whose conversation has started fails instead of rebuilding missing Codex context from the Harness transcript. Failed unpublished thread creation archives the product thread as part of rollback.

Each admitted Harness turn sends only its new text input. Codex remains authoritative for model context, native tools, skills, MCP configuration, sandbox behavior, and compaction. The Harness Session is the deterministic UI and audit projection. Assistant final text, streamed text, reasoning summaries, and allowlisted command, file-change, MCP, dynamic-tool, web-search, and image-view activity use existing Session events; the activity projection records product facts and never executes a Harness tool. Active input uses native `turn/steer` and cancellation uses `turn/interrupt`.

Command and file-change approvals route through `dsh-user-approval`; Codex questions route through `dsh-user-questions`. Missing services, malformed requests, secret plain-text questions, and unsupported server requests fail closed. The adapter grants at most the requested turn-scoped permissions and never stores Codex credentials.

## Model selection

The factory implements the provider-neutral Agent model directory through app-server `model/list`. The Host can select only a visible Codex model and one of that model's advertised reasoning efforts. A selection is captured at the start of the next turn, so an in-flight turn keeps its original model provenance.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `cwd` | launch cwd | Stable app-server cwd when the Session does not provide one. |
| `env` | `{}` | Explicit environment layered through the managed subprocess service. |
| `disposeGraceMs` | `3000` | Grace between managed process-tree termination tiers. |

Production requires the official `codex` executable on `PATH` and an already authenticated native Codex home. This package does not install Codex, perform browser login, read ChatGPT credentials, or fall back to a DeepSeek API.

## Model Experience

### Native Codex thread input

#### What the model sees

For each Harness turn, `turn/start` contains only the newly admitted user text. Earlier conversation, native tool activity, product compaction, system instructions, skills, and MCP configuration come from the persistent Codex thread and native Codex installation; this package adds no Harness system prompt or Harness tool schema.

#### Token effect

Direct Harness input grows only by the new user text. Codex-owned history, instructions, tool schemas, and tool results have product-managed token effects that are not reconstructed or metered from the Harness Session projection.

#### KV Cache effect

Continuity follows the persistent Codex thread. Changing the selected model or reasoning effort can change provider-side reuse; appending a new Harness turn does not rewrite the earlier Harness transcript into the request.

## Known Limitations and Deferred Work

- **Started conversations require their Codex thread** — a missing or unavailable linked thread fails instead of silently starting with incomplete context; only a never-started Session may establish or replace its pre-turn link during resume.
- **No Harness-session fork yet** — seeded creation is rejected until Codex exposes a native thread-fork contract that preserves product context.
- **Text user input only in the first release** — non-text Harness message blocks are rejected at admission.
- **Local single-user deployment first** — installation, authentication, subscription entitlement, and CLI compatibility remain deployment responsibilities.
- **Shared-process failure domain** — an unexpected app-server exit fails all live operations; persisted threads can be resumed after the Host restarts.
