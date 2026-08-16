/**
 * Validated, multiplexable client for the official Codex app-server stdio
 * protocol. Product policy and Session projection belong to consumers.
 *
 * @module @deepseek-ai/dsh-codex-app-server
 */

import type { Readable, Writable } from 'node:stream'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** JSON object accepted at the product protocol boundary. */
export type CodexJsonObject = Record<string, unknown>

/** Opaque nonblank reasoning-effort value exposed by app-server model discovery. */
export type CodexReasoningEffort = string

/** One validated thread identity returned by start or resume. */
export interface CodexThreadRef {
  readonly id: string
  readonly ephemeral: boolean | undefined
  readonly model: string | undefined
}

/** Native resume refusal for a thread that has not materialized a first rollout. */
export class CodexThreadNoRolloutError extends Error {
  /**
   * @param threadId - exact native thread identity that Codex could not resume.
   * @param cause - validated JSON-RPC response error returned by app-server.
   */
  constructor(readonly threadId: string, cause: JsonRpcResponseError) {
    super(`codex-app-server: no rollout exists for thread "${threadId}"`, { cause })
    this.name = 'CodexThreadNoRolloutError'
  }
}

/** One validated turn identity returned by `turn/start`. */
export interface CodexTurnRef {
  readonly id: string
}

/** A model row reduced to fields required by provider-neutral consumers. */
export interface CodexModelInfo {
  readonly id: string
  readonly model: string
  readonly displayName: string
  readonly description: string
  readonly hidden: boolean
  readonly isDefault: boolean
  readonly defaultReasoningEffort: CodexReasoningEffort
  readonly supportedReasoningEfforts: readonly CodexReasoningEffort[]
}

/** Thread creation values supported by the shared gateway. */
export interface CodexStartThreadOptions {
  readonly cwd: string
  readonly ephemeral: boolean
  readonly model?: string
}

/** Thread resume overrides supported by the shared gateway. */
export interface CodexResumeThreadOptions {
  readonly cwd?: string
  readonly model?: string
}

/** Turn creation values supported by the shared gateway. */
export interface CodexStartTurnOptions {
  readonly threadId: string
  readonly texts: readonly string[]
  readonly model?: string
  readonly effort?: CodexReasoningEffort
}

/** App-server notification after JSON-object normalization. */
export interface CodexAppServerNotification {
  readonly method: string
  readonly params: CodexJsonObject
}

/** App-server request handler installed by the embedding runtime. */
export type CodexAppServerRequestHandler = (
  method: string,
  params: CodexJsonObject,
) => Promise<unknown>

/** Notification observer installed by an embedding runtime. */
export type CodexAppServerNotificationHandler = (
  notification: CodexAppServerNotification,
) => void

/** Default grace between managed process-tree termination tiers. */
export const DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS = 3_000

/**
 * Resolve the fixed native app-server command for one platform.
 * @param platform - Node platform whose executable dispatch rules apply.
 * @returns the fixed argv used to start official Codex app-server over stdio.
 */
export function codexAppServerArgv(
  platform: NodeJS.Platform = process.platform,
): string[] {
  return platform === 'win32'
    ? ['cmd.exe', '/d', '/s', '/c', 'codex', 'app-server', '--stdio']
    : ['codex', 'app-server', '--stdio']
}

function object(value: unknown, label: string): CodexJsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`codex-app-server: invalid ${label}`)
  }
  return value as CodexJsonObject
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`codex-app-server: invalid ${label}`)
  }
  return value
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`codex-app-server: invalid ${label}`)
  }
  return value
}

function reasoningEffort(value: unknown, label: string): CodexReasoningEffort {
  return string(value, label)
}

function thrown(value: unknown): Error {
  /* v8 ignore next -- protocol and stream failures reject with Error. */
  return value instanceof Error ? value : new Error(String(value))
}

function textInput(texts: readonly string[]): Array<{ type: 'text'; text: string; text_elements: [] }> {
  if (texts.length === 0 || texts.every(text => text.trim().length === 0)) {
    throw new Error('codex-app-server: turn input must contain nonblank text')
  }
  return texts.map(text => ({ type: 'text', text, text_elements: [] }))
}

/**
 * One app-server protocol connection that can multiplex many persisted threads.
 *
 * The client exposes only the product operations current Harness consumers use.
 * It validates identities and model rows at the boundary, while notification
 * item validation and interaction policy remain with the owning consumer.
 */
export class CodexAppServerClient {
  private readonly transport: JsonRpcLineTransport
  private readonly fatal = Promise.withResolvers<never>()
  private readonly notifications = new Set<CodexAppServerNotificationHandler>()
  private requestHandler: CodexAppServerRequestHandler | undefined
  private started = false
  private closed = false

  /** Rejects once when the protocol stream or a consumer handler fails. */
  readonly failure: Promise<never>

  constructor(
    private readonly input: Readable,
    output: Writable,
  ) {
    this.failure = this.fatal.promise
    void this.failure.catch(() => {})
    this.transport = new JsonRpcLineTransport(input, output)
    this.transport.onRequest(async (method, params) => {
      try {
        const handler = this.requestHandler
        if (handler === undefined) {
          throw new Error(`codex-app-server: unsupported server request ${JSON.stringify(method)}`)
        }
        return await handler(method, params)
      } catch (error: unknown) {
        throw thrown(error)
      }
    })
    this.transport.onNotification((method, params) => {
      try {
        const notification = { method, params }
        for (const handler of this.notifications) handler(notification)
      } catch (error: unknown) {
        this.fail(thrown(error))
      }
    })
    input.on('error', this.onInputError)
    input.on('end', this.onInputEnd)
    output.on('error', this.onOutputError)
  }

  /** Attach protocol listeners. Idempotent until close. */
  start(): void {
    if (this.closed) throw new Error('codex-app-server: client is closed')
    if (this.started) return
    this.started = true
    this.transport.start()
  }

  /**
   * Perform the required initialize/initialized handshake.
   * @param signal - optional cancellation signal for startup.
   */
  async initialize(signal?: AbortSignal): Promise<void> {
    object(await this.request('initialize', {
      clientInfo: {
        name: 'deepseek-harness',
        title: 'DeepSeek Harness',
        version: '0.0.1',
      },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false,
      },
    }, signal), 'initialize response')
    this.transport.notify('initialized')
    await this.guard(this.transport.flush(), signal)
  }

  /**
   * Create one thread and return its validated identity.
   * @param options - persistent-thread cwd, ephemerality, and optional model.
   * @param signal - optional cancellation signal for product creation.
   * @returns the validated thread identity and product-selected model.
   */
  async startThread(
    options: CodexStartThreadOptions,
    signal?: AbortSignal,
  ): Promise<CodexThreadRef> {
    const response = object(await this.request('thread/start', {
      cwd: options.cwd,
      ephemeral: options.ephemeral,
      ...(options.model === undefined ? {} : { model: options.model }),
    }, signal), 'thread/start response')
    const thread = object(response.thread, 'thread/start thread')
    return {
      id: string(thread.id, 'thread/start thread id'),
      ephemeral: thread.ephemeral === undefined
        ? undefined
        : boolean(thread.ephemeral, 'thread/start ephemeral flag'),
      model: response.model === undefined ? undefined : string(response.model, 'thread/start model'),
    }
  }

  /**
   * Resume one exact persisted thread and return its validated identity.
   * @param threadId - exact native thread identity recorded by the consumer.
   * @param options - optional cwd and model overrides accepted by resume.
   * @param signal - optional cancellation signal for product resume.
   * @returns the validated resumed thread identity and selected model.
   */
  async resumeThread(
    threadId: string,
    options: CodexResumeThreadOptions = {},
    signal?: AbortSignal,
  ): Promise<CodexThreadRef> {
    let raw: unknown
    try {
      raw = await this.request('thread/resume', {
        threadId,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.model === undefined ? {} : { model: options.model }),
      }, signal)
    } catch (error: unknown) {
      if (error instanceof JsonRpcResponseError && error.message.includes('no rollout found for thread id')) {
        throw new CodexThreadNoRolloutError(threadId, error)
      }
      throw error
    }
    const response = object(raw, 'thread/resume response')
    const thread = object(response.thread, 'thread/resume thread')
    const resumedId = string(thread.id, 'thread/resume thread id')
    if (resumedId !== threadId) {
      throw new Error('codex-app-server: thread/resume returned a conflicting thread id')
    }
    return {
      id: resumedId,
      ephemeral: thread.ephemeral === undefined
        ? undefined
        : boolean(thread.ephemeral, 'thread/resume ephemeral flag'),
      model: response.model === undefined ? undefined : string(response.model, 'thread/resume model'),
    }
  }

  /**
   * Best-effort archive for a thread created by an unpublished transaction.
   * @param threadId - exact newly created native thread identity.
   * @param signal - optional cancellation signal for rollback cleanup.
   */
  async archiveThread(threadId: string, signal?: AbortSignal): Promise<void> {
    object(await this.request('thread/archive', { threadId }, signal), 'thread/archive response')
  }

  /**
   * Start one turn and return the validated product turn identity.
   * @param options - exact thread, new text input, and optional model controls.
   * @param signal - optional cancellation signal for turn creation.
   * @returns the validated active product turn identity.
   */
  async startTurn(
    options: CodexStartTurnOptions,
    signal?: AbortSignal,
  ): Promise<CodexTurnRef> {
    const response = object(await this.request('turn/start', {
      threadId: options.threadId,
      input: textInput(options.texts),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
    }, signal), 'turn/start response')
    const turn = object(response.turn, 'turn/start turn')
    return { id: string(turn.id, 'turn/start turn id') }
  }

  /**
   * Add text to the currently active exact turn.
   * @param threadId - exact native thread identity.
   * @param expectedTurnId - active product turn identity used as a race guard.
   * @param texts - nonblank new user text to steer into the turn.
   * @param signal - optional cancellation signal for steering.
   */
  async steerTurn(
    threadId: string,
    expectedTurnId: string,
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    object(await this.request('turn/steer', {
      threadId,
      expectedTurnId,
      input: textInput(texts),
    }, signal), 'turn/steer response')
  }

  /**
   * Interrupt one exact active turn.
   * @param threadId - exact native thread identity.
   * @param turnId - exact active product turn identity.
   * @param signal - optional cancellation signal for the interrupt request.
   */
  async interruptTurn(
    threadId: string,
    turnId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    object(await this.request('turn/interrupt', { threadId, turnId }, signal), 'turn/interrupt response')
  }

  /**
   * List and validate every visible model across app-server pages.
   * @param signal - optional cancellation signal for paginated discovery.
   * @returns all validated model rows, including hidden markers for consumer filtering.
   */
  async listModels(signal?: AbortSignal): Promise<readonly CodexModelInfo[]> {
    const models: CodexModelInfo[] = []
    let cursor: string | null = null
    do {
      const response = object(await this.request('model/list', {
        ...(cursor === null ? {} : { cursor }),
      }, signal), 'model/list response')
      if (!Array.isArray(response.data)) {
        throw new Error('codex-app-server: invalid model/list data')
      }
      for (const value of response.data) {
        const model = object(value, 'model/list model')
        if (!Array.isArray(model.supportedReasoningEfforts)) {
          throw new Error('codex-app-server: invalid model reasoning efforts')
        }
        models.push({
          id: string(model.id, 'model id'),
          model: string(model.model, 'model slug'),
          displayName: string(model.displayName, 'model display name'),
          description: typeof model.description === 'string' ? model.description : '',
          hidden: boolean(model.hidden, 'model hidden flag'),
          isDefault: boolean(model.isDefault, 'model default flag'),
          defaultReasoningEffort: reasoningEffort(model.defaultReasoningEffort, 'default reasoning effort'),
          supportedReasoningEfforts: model.supportedReasoningEfforts.map((entry) => {
            const option = object(entry, 'reasoning effort option')
            return reasoningEffort(option.reasoningEffort, 'reasoning effort')
          }),
        })
      }
      if (response.nextCursor !== null && response.nextCursor !== undefined) {
        cursor = string(response.nextCursor, 'model/list next cursor')
      } else {
        cursor = null
      }
    } while (cursor !== null)
    return models
  }

  /**
   * Subscribe to normalized notifications.
   * @param handler - consumer callback for validated method/params envelopes.
   * @returns a disposer that detaches this exact handler.
   */
  onNotification(handler: CodexAppServerNotificationHandler): () => void {
    this.notifications.add(handler)
    return () => { this.notifications.delete(handler) }
  }

  /**
   * Install the sole server-request router.
   * @param handler - embedding runtime responsible for interaction policy.
   * @returns a disposer that removes the handler if it is still current.
   */
  setRequestHandler(handler: CodexAppServerRequestHandler): () => void {
    if (this.requestHandler !== undefined) {
      throw new Error('codex-app-server: request handler already registered')
    }
    this.requestHandler = handler
    return () => {
      if (this.requestHandler === handler) this.requestHandler = undefined
    }
  }

  /** Detach listeners and reject pending operations. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.input.off('error', this.onInputError)
    this.input.off('end', this.onInputEnd)
    // Retain the output error listener for the stream lifetime. Process
    // teardown can emit a late EPIPE after protocol close; it must remain an
    // observed product failure rather than an unhandled EventEmitter error.
    this.transport.close()
    this.fail(new Error('codex-app-server: client closed'))
  }

  private request(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    return this.guard(this.transport.request(method, params, signal), signal)
  }

  private async guard<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted === true) {
      void pending.catch(() => {})
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error(`codex-app-server: request aborted: ${String(signal.reason)}`)
    }
    return await Promise.race([pending, this.failure])
  }

  private fail(error: Error): void {
    this.fatal.reject(error)
  }

  private readonly onInputError = (error: Error): void => { this.fail(error) }
  private readonly onOutputError = (error: Error): void => { this.fail(error) }
  private readonly onInputEnd = (): void => {
    this.fail(new Error('codex-app-server: protocol stream closed'))
  }
}

/** Inputs required to own one persistent native app-server process. */
export interface CodexAppServerHostOptions {
  /** Stable process working directory; individual threads still supply their own cwd. */
  readonly cwd: string
  /** Explicit deployment environment layered by the subprocess service. */
  readonly env?: Record<string, string>
  /** Managed process-tree termination grace. */
  readonly disposeGraceMs?: number
  /** Shared subprocess service spawn operation. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
}

/**
 * Lifecycle owner for one initialized app-server process shared by many threads.
 *
 * Concurrent callers receive the same client and trigger one spawn. Disposal
 * aborts unpublished startup, closes the protocol, terminates the managed tree,
 * and waits for the subprocess owner to prove complete exit.
 */
export class CodexAppServerHost {
  private readonly abort = new AbortController()
  private readonly fatal = Promise.withResolvers<never>()
  private starting: Promise<CodexAppServerClient> | undefined
  private client: CodexAppServerClient | undefined
  private child: SubprocessHandle | undefined
  private closing = false
  private disposal: Promise<void> | undefined

  /** Rejects when the published shared process or protocol fails unexpectedly. */
  readonly failure: Promise<never>

  constructor(private readonly options: CodexAppServerHostOptions) {
    this.failure = this.fatal.promise
    void this.failure.catch(() => {})
  }

  /**
   * Start once and return the shared initialized client.
   * @param signal - optional caller cancellation combined with Host disposal.
   * @returns the single initialized client shared by concurrent callers.
   */
  start(signal?: AbortSignal): Promise<CodexAppServerClient> {
    if (this.closing) {
      return Promise.reject(new Error('codex-app-server: host is closing'))
    }
    if (this.client !== undefined) return Promise.resolve(this.client)
    if (this.starting !== undefined) return this.starting
    const startupSignal = signal === undefined
      ? this.abort.signal
      : AbortSignal.any([signal, this.abort.signal])
    const started = this.startOwned(startupSignal)
    this.starting = started
    void started.catch(() => {
      if (this.starting === started) this.starting = undefined
    })
    return started
  }

  /** Dispose to complete process-tree quiescence. Idempotent. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.closing = true
    this.abort.abort(new Error('codex-app-server: host disposed during startup'))
    this.disposal = this.disposeOwned()
    return this.disposal
  }

  private async startOwned(signal: AbortSignal): Promise<CodexAppServerClient> {
    const child = this.options.spawn({
      argv: codexAppServerArgv(),
      cwd: this.options.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: this.options.disposeGraceMs ?? DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS,
      env: this.options.env ?? {},
    })
    this.child = child
    if (child.stdout === undefined || child.stdin === undefined) {
      const error = new Error('codex-app-server: managed process did not expose stdio pipes')
      await this.rollbackStartup(error)
      throw error
    }
    const client = new CodexAppServerClient(child.stdout, child.stdin)
    const processFailure: Promise<never> = child.done.then(
      outcome => Promise.reject(new Error(
        'codex-app-server: process exited '
        + `(code ${String(outcome.exitCode)}, signal ${String(outcome.signal)})`,
      )),
      (error: unknown) => Promise.reject(thrown(error)),
    )
    void processFailure.catch((error: unknown) => {
      if (!this.closing) this.fail(thrown(error))
    })
    void client.failure.catch((error: unknown) => {
      if (!this.closing) this.fail(thrown(error))
    })
    try {
      client.start()
      await Promise.race([client.initialize(signal), processFailure])
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error(`codex-app-server: startup aborted: ${String(signal.reason)}`)
      }
      this.client = client
      return client
    } catch (error: unknown) {
      client.close()
      await this.rollbackStartup(thrown(error))
      throw error
    }
  }

  private async rollbackStartup(startupError: Error): Promise<void> {
    try {
      await this.stopChild()
    } catch (cleanupError: unknown) {
      throw new AggregateError([startupError, thrown(cleanupError)], 'codex-app-server: startup rollback failed')
    }
  }

  private async disposeOwned(): Promise<void> {
    const starting = this.starting
    if (starting !== undefined) await starting.catch(() => {})
    this.client?.close()
    await this.stopChild()
  }

  private async stopChild(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (child === undefined) return
    if (child.pid <= 0) {
      await child.done.catch(() => {})
      return
    }
    try {
      child.stdin?.end()
    } catch {
      // A concurrently closed stdin does not change tree ownership below.
    }
    child.terminate()
    await child.waitForExit()
    await child.done
  }

  private fail(error: Error): void {
    this.fatal.reject(error)
  }
}
