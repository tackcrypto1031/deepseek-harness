# `@deepseek-ai/dsh-llm-codex`

English | [中文](README.zh.md)

Provider-routed LLM adapter backed by the official Codex app-server and the user's existing Codex login. It registers `codex` beside API-backed providers, so the ordinary Harness Agent loop can change providers between turns without replacing the Session or its transcript.

Each Codex call starts an ephemeral native thread and sends a text rendering of the complete Harness conversation. This makes the Harness Session the context source of truth across `codex` and API models. Codex keeps its native instructions, skills, MCP configuration, sandbox, and tools; Harness system text and tool schemas are not installed into the native thread. Command and file approvals and user questions still route through the active Harness Agent when the call belongs to a Session.

The `codex` model id means “use the installed Codex CLI default.” Visible native models and their reasoning efforts come from `model/list`. The package reads no ChatGPT credential and performs no login flow.

## Configuration

`cwd` selects the fallback native working directory, `env` layers explicit subprocess environment values, and `disposeGraceMs` controls managed process-tree shutdown. A Session workspace overrides the fallback for its calls.

## Model Experience

### Codex request transcript

#### What the model sees

The `codex` provider receives the complete text transcript in a wrapper that asks it to answer the latest user request and preserves native Codex instructions as authoritative. Image blocks are rejected before native dispatch. Codex-native tool activity is not translated into Harness tool-call blocks; the adapter returns the final answer as one assistant text block.

#### Token effect

Each request includes the complete Harness text transcript. The request therefore grows with the conversation, even though only the completed Codex answer is appended to the Harness transcript.

#### KV Cache effect

Every call uses a fresh ephemeral thread and resends the complete text transcript, so provider-side thread cache continuity is not promised. Switching providers preserves conversation meaning through the Harness transcript instead of a product-private thread.

## Known Limitations and Deferred Work

- **Text transcript only** — image input is rejected, and provider-private reasoning or tool activity is not replayed when another model receives the transcript.
- **Final-answer streaming** — the adapter emits the completed final answer as one text delta; live Codex commentary and item progress remain native-protocol details.
- **Fresh native thread per call** — textual continuity survives model switching, while product-private compaction and thread-local tool history do not.
