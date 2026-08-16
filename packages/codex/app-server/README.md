# `@deepseek-ai/dsh-codex-app-server`

English | [中文](README.zh.md)

Validated JSON-RPC client and persistent process Host for the official Codex app-server stdio protocol. It is a deep Module shared by product adapters: the small Interface exposes thread, turn, model, notification, and server-request operations, while framing, request correlation, stream failure, response validation, and process-tree teardown remain private.

The client does not choose product policy, persist thread mappings, project items into a Harness Session, or approve requests. An embedding runtime can supply streams directly or use `CodexAppServerHost`, which lazily starts one managed native process and shares its initialized client across many threads.

## API

`CodexAppServerClient` performs `initialize`/`initialized`, starts and resumes threads, starts, steers, and interrupts turns, archives unpublished threads, lists models, dispatches notifications, and installs one server-request router. `failure` rejects on protocol stream failure or a consumer handler failure. `close()` is idempotent and rejects outstanding operations.

`CodexAppServerHost` owns one process obtained through `dsh-subprocess`. Concurrent `start()` calls share one initialization, and `dispose()` aborts unpublished startup, closes the protocol, terminates the managed tree, and waits for complete exit.

The public types deliberately contain only fields used by current Harness consumers. Supporting another product field or method requires a consumer and boundary validation; generated upstream protocol JSON is not re-exported as a durable Harness contract.

## Model Experience

None, as this package adapts the product protocol and contributes no model-visible prompt or tool schema by itself.

#### KV Cache effect

None directly; the embedding Codex runtime determines thread continuity and model requests.

## Known Limitations and Deferred Work

- **Pinned protocol subset** — the client validates the app-server methods used by current consumers and fails unknown server requests through the embedding router; compatibility with a new Codex CLI baseline requires refreshed contract and real-product tests.
- **Stdio only** — WebSocket and daemon proxy transports are not exposed because the first consumer owns one local managed process.
- **No automatic restart** — an unexpected process exit fails the shared Host; the embedding Agent runtime decides when persisted threads may be resumed through a replacement Host.
