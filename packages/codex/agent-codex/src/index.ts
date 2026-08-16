/** Codex-backed primary AgentFactory and shared app-server process owner. */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  emitAgentEvent,
  type Agent,
  type AgentFactory,
  type AgentHandle,
  type AgentModelCatalog,
  type AgentOptions,
  type CreateAgentOptions,
  type ModelSelection,
  type ResumeAgentOptions,
  type SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import {
  CodexAppServerHost,
  CodexThreadNoRolloutError,
  DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS,
  type CodexAppServerClient,
} from '@deepseek-ai/dsh-codex-app-server'
import { SessionPreparation } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { CodexPrimaryAgent } from './agent.ts'
import './types.ts'

export { CodexPrimaryAgent } from './agent.ts'
export type {} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    codexAgent: CodexAgentRuntime
  }
}

/** Deployment-owned app-server process configuration. */
export interface Config {
  /** Stable cwd for the shared native process; defaults to the launch cwd. */
  cwd?: string
  /** Explicit environment layered through the subprocess service. */
  env?: Record<string, string>
  /** Grace in milliseconds for managed process-tree termination. */
  disposeGraceMs?: number
}

/** Runtime schema for the Codex primary AgentFactory. */
export const Config: z<Config> = z.object({
  cwd: z.string(),
  env: z.dict(z.string()).default({}),
  disposeGraceMs: z.number().default(DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS),
})

interface PreparedLifecycle {
  readonly agent: CodexPrimaryAgent
  publish(source: SessionStartSource): AgentHandle
  dispose(): Promise<void>
}

function thrown(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** `codex` is the profile-level sentinel for the native app-server default. */
function configuredModel(options: AgentOptions | undefined): { model: string } | Record<never, never> {
  const model = options?.model
  return model === undefined || model === 'codex' ? {} : { model }
}

async function raceAbort<T>(pending: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([Promise.resolve(pending), aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Start an abortable operation and release a preparation that arrives after cancellation. */
async function raceAbortPreparation(
  operation: () => Promise<SessionPreparation>,
  signal: AbortSignal,
): Promise<SessionPreparation> {
  if (signal.aborted) signal.throwIfAborted()
  const pending = Promise.resolve().then(operation)
  try {
    return await raceAbort(pending, signal)
  } catch (error: unknown) {
    if (signal.aborted) {
      void pending.then((preparation) => {
        preparation[Symbol.dispose]()
      }, () => undefined)
    }
    throw error
  }
}

/** Read the latest pre-turn mapping, or admit one never-started Session for initial linking. */
function linkedThreadId(session: Session): string | undefined {
  const links = session.events.filter(event => event.type === 'codex/thread-linked')
  const firstTurn = session.events.find(event => event.type === 'turn/start')
  if (links.length === 0) {
    if (firstTurn === undefined) return undefined
    throw new Error(
      `agent-codex: session "${session.id}" must contain exactly one codex/thread-linked event; found ${links.length}`,
    )
  }
  if (firstTurn !== undefined && links.some(link => link.seq > firstTurn.seq)) {
    throw new Error(`agent-codex: session "${session.id}" contains a Codex thread link after its first turn`)
  }
  const ids = links.map((link) => {
    const data: unknown = link.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`agent-codex: session "${session.id}" has an unsupported Codex thread link`)
    }
    const record = data as Record<string, unknown>
    if (record.protocolVersion !== 1 || typeof record.threadId !== 'string' || record.threadId.length === 0) {
      throw new Error(`agent-codex: session "${session.id}" has an unsupported Codex thread link`)
    }
    return record.threadId
  })
  return ids.at(-1)
}

/** Primary factory whose Agents are backed by persisted Codex threads. */
export class CodexAgentRuntime extends Service implements AgentFactory {
  static inject = ['agents', 'sessions', 'subprocess']

  private readonly abort = new AbortController()
  private readonly host: CodexAppServerHost
  private readonly live = new Set<() => Promise<void>>()
  private readonly agentsByThread = new Map<string, CodexPrimaryAgent>()
  private clientPromise: Promise<CodexAppServerClient> | undefined
  private requestRouterInstalled = false

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'codexAgent')
    const disposeGraceMs = config.disposeGraceMs ?? DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS
    if (!Number.isFinite(disposeGraceMs) || disposeGraceMs <= 0 || disposeGraceMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`agent-codex: disposeGraceMs must be within 1..${MAX_TIMER_DELAY_MS}`)
    }
    this.host = new CodexAppServerHost({
      cwd: config.cwd ?? process.cwd(),
      env: config.env ?? {},
      disposeGraceMs,
      spawn: spec => ctx.subprocess.spawn(spec),
    })
    ctx.effect(() => () => this.disposeRuntime(), 'codexAgent.transactions()')
    ctx.effect(() => ctx.agents.setFactory(this), 'codexAgent.setFactory()')
  }

  /**
   * Create and publish one Agent only after its persistent Codex thread exists.
   * @param ownerCtx - caller context that owns the published Agent lifecycle.
   * @param options - new Session identity, workspace metadata, model choice, and setup callback.
   * @returns the published Agent handle linked to the new product thread.
   */
  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    if (options.seed !== undefined && options.seed.length > 0) {
      throw new Error('agent-codex: seeded creation is unsupported until native Codex thread fork exists')
    }
    const cwd = options.meta?.cwd ?? this.config.cwd ?? process.cwd()
    const preparation = SessionPreparation.create(this.ctx.sessions.prepare(options.sessionId, {
      meta: { ...options.meta, cwd },
    }))
    let threadId: string | undefined
    let client: CodexAppServerClient | undefined
    let prepared: PreparedLifecycle | undefined
    try {
      const lifecycleAbort = AbortSignal.any([
        this.abort.signal,
        ...options.signal === undefined ? [] : [options.signal],
      ])
      client = await this.client(lifecycleAbort)
      const thread = await client.startThread({
        cwd,
        ephemeral: false,
        ...configuredModel(options.agentOptions),
      }, lifecycleAbort)
      threadId = thread.id
      preparation.session.append('codex/thread-linked', { threadId, protocolVersion: 1 })
      const agentOptions: AgentOptions = {
        ...options.agentOptions,
        provider: 'codex',
        model: thread.model ?? options.agentOptions?.model ?? 'codex',
      }
      prepared = this.prepare(ownerCtx, preparation.session, agentOptions, client, threadId, lifecycleAbort)
      const setupCommit = await raceAbort(options.setup?.(prepared.agent.ctx), lifecycleAbort)
      setupCommit?.commit()
      return prepared.publish('startup')
    } catch (error: unknown) {
      await prepared?.dispose()
      if (threadId !== undefined && client !== undefined) {
        try {
          await client.archiveThread(threadId)
        } catch (archiveError: unknown) {
          throw new AggregateError([thrown(error), thrown(archiveError)], 'agent-codex: creation rollback failed')
        }
      }
      throw error
    } finally {
      preparation[Symbol.dispose]()
    }
  }

  /**
   * Resume a persisted Session through its Codex thread, linking it first only while no turn exists.
   * @param ownerCtx - caller context that owns the resumed Agent lifecycle.
   * @param options - persisted Session identity, model choice, and setup callback.
   * @returns the published Agent handle after native resume or safe initial linking succeeds.
   */
  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('agent-codex: cannot resume because session persistence is not configured')
    }
    const id = options.resumeSessionId
    const ownerAbort = new AbortController()
    const unfollowOwner = ownerCtx.effect(() => () => {
      ownerAbort.abort(new Error(`agent-codex: agent "${id}" owner disposed during resume`))
    }, `codexAgent.resume-load(${id})`)
    const loadAbort = AbortSignal.any([
      this.abort.signal,
      ownerAbort.signal,
      ...options.signal === undefined ? [] : [options.signal],
    ])
    let preparation: SessionPreparation | undefined
    let prepared: PreparedLifecycle | undefined
    let client: CodexAppServerClient | undefined
    let createdThreadId: string | undefined
    try {
      try {
        preparation = await raceAbortPreparation(
          () => persistence.prepare(id, loadAbort),
          loadAbort,
        )
      } finally {
        await unfollowOwner()
      }
      ownerCtx.fiber.assertActive()
      const lifecycleAbort = AbortSignal.any([
        this.abort.signal,
        ...options.signal === undefined ? [] : [options.signal],
      ])
      const session = preparation.session
      const linked = linkedThreadId(session)
      const blank = !session.events.some(event => event.type === 'turn/start')
      client = await this.client(lifecycleAbort)
      const activeClient = client
      const startThread = () => activeClient.startThread({
        cwd: session.header.cwd ?? this.config.cwd ?? process.cwd(),
        ephemeral: false,
        ...configuredModel(options.agentOptions),
      }, lifecycleAbort)
      let thread
      if (linked === undefined) {
        thread = await startThread()
      } else {
        try {
          thread = await activeClient.resumeThread(linked, {
            ...session.header.cwd === undefined ? {} : { cwd: session.header.cwd },
            ...configuredModel(options.agentOptions),
          }, lifecycleAbort)
        } catch (error: unknown) {
          if (!blank || !(error instanceof CodexThreadNoRolloutError)) throw error
          thread = await startThread()
        }
      }
      const threadId = thread.id
      if (linked !== threadId) {
        createdThreadId = threadId
        session.append('codex/thread-linked', { threadId, protocolVersion: 1 })
      }
      const agentOptions: AgentOptions = {
        ...options.agentOptions,
        provider: 'codex',
        model: thread.model ?? options.agentOptions?.model ?? 'codex',
      }
      prepared = this.prepare(ownerCtx, session, agentOptions, activeClient, threadId, lifecycleAbort)
      const setupCommit = await raceAbort(options.setup?.(prepared.agent.ctx), lifecycleAbort)
      setupCommit?.commit()
      return prepared.publish('resume')
    } catch (error: unknown) {
      await prepared?.dispose()
      if (createdThreadId !== undefined && client !== undefined) {
        try {
          await client.archiveThread(createdThreadId)
        } catch (archiveError: unknown) {
          throw new AggregateError(
            [thrown(error), thrown(archiveError)],
            'agent-codex: blank-session linking rollback failed',
          )
        }
      }
      throw error
    } finally {
      preparation?.[Symbol.dispose]()
    }
  }

  /**
   * Read the visible model and reasoning-effort directory from Codex app-server.
   * @param agent - live Codex Agent whose current selection heads the catalog.
   * @param signal - optional cancellation signal for model discovery.
   * @returns a provider-neutral model catalog backed only by Codex-reported choices.
   */
  async listModels(agent: Agent, signal?: AbortSignal): Promise<AgentModelCatalog> {
    const owned = this.ownedAgent(agent)
    const operationSignal = signal ?? this.abort.signal
    const client = await this.client(operationSignal)
    const models = await client.listModels(operationSignal)
    return {
      current: owned.modelSelection(),
      groups: [{
        id: 'codex',
        name: 'Codex Subscription',
        models: models.filter(model => !model.hidden).map(model => ({
          id: model.model,
          name: model.displayName,
          ...model.description.length === 0 ? {} : { description: model.description },
          reasoning: {
            efforts: model.supportedReasoningEfforts.map(effort => ({ id: effort, name: effort })),
            defaultEffort: model.defaultReasoningEffort,
          },
        })),
      }],
    }
  }

  /**
   * Validate and stage a Codex model choice for the Agent's next turn.
   * @param agent - live Codex Agent that receives the future selection.
   * @param selection - requested Codex model and optional reasoning effort.
   * @param signal - optional cancellation signal for catalog validation.
   * @returns the accepted provider-neutral selection.
   */
  async selectModel(
    agent: Agent,
    selection: ModelSelection,
    signal?: AbortSignal,
  ): Promise<ModelSelection> {
    if (selection.provider !== 'codex') {
      throw new Error(`agent-codex: provider must be "codex", received ${JSON.stringify(selection.provider)}`)
    }
    const owned = this.ownedAgent(agent)
    const operationSignal = signal ?? this.abort.signal
    const client = await this.client(operationSignal)
    const models = await client.listModels(operationSignal)
    const model = models.find(candidate => !candidate.hidden && candidate.model === selection.model)
    if (model === undefined) throw new Error(`agent-codex: model ${JSON.stringify(selection.model)} is unavailable`)
    const effort = selection.reasoningEffort
    if (effort !== undefined && !model.supportedReasoningEfforts.includes(effort)) {
      throw new Error(
        `agent-codex: reasoning effort ${JSON.stringify(effort)} is unsupported by ${JSON.stringify(selection.model)}`,
      )
    }
    owned.selectModel(selection.model, effort)
    return { ...selection }
  }

  private async client(signal: AbortSignal): Promise<CodexAppServerClient> {
    if (this.clientPromise === undefined) {
      const starting = this.host.start(signal)
      this.clientPromise = starting
      void starting.catch(() => {
        if (this.clientPromise === starting) this.clientPromise = undefined
      })
    }
    const client = await this.clientPromise
    if (!this.requestRouterInstalled) {
      client.setRequestHandler((method, params) => this.routeServerRequest(method, params))
      this.requestRouterInstalled = true
    }
    return client
  }

  private prepare(
    ownerCtx: Context,
    session: Session,
    options: AgentOptions,
    client: CodexAppServerClient,
    threadId: string,
    signal: AbortSignal,
  ): PreparedLifecycle {
    ownerCtx.fiber.assertActive()
    signal.throwIfAborted()
    const agent = new CodexPrimaryAgent(this.ctx, session.id, options, session, client, threadId)
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let published = false
    let disposing: Promise<void> | undefined
    let unfollowOwner: (() => Promise<void> | void) | undefined
    const dispose = (ownerTriggered = false): Promise<void> => (disposing ??= (async () => {
      agent.cancel({ kind: 'disposed' })
      await agent.whenIdle()
      agent.detach()
      await agent.scope.dispose()
      detachAgent?.()
      detachSession?.()
      if (this.agentsByThread.get(threadId) === agent) this.agentsByThread.delete(threadId)
      this.live.delete(dispose)
      if (!ownerTriggered) await unfollowOwner?.()
    })())
    this.live.add(dispose)
    try {
      unfollowOwner = ownerCtx.effect(() => () => {
        if (disposing !== undefined) return
        return dispose(true)
      }, `codexAgent.lifecycle(${session.id})`)
    } catch (error: unknown) {
      this.live.delete(dispose)
      agent.detach()
      void agent.scope.dispose()
      throw error
    }
    return {
      agent,
      publish: (source) => {
        signal.throwIfAborted()
        if (this.agentsByThread.has(threadId)) {
          throw new Error(`agent-codex: Codex thread "${threadId}" is already bound to a live agent`)
        }
        this.agentsByThread.set(threadId, agent)
        detachSession = agent.ctx.sessions.enter(session)
        detachAgent = this.ctx.agents.enter(agent, ownerCtx.agent)
        agent.ctx.sessions.announce(session)
        this.ctx.agents.announce(agent)
        emitAgentEvent(this.ctx, agent, 'agent/session-start', { source })
        published = true
        return { agent, dispose }
      },
      dispose: async () => {
        await dispose()
        if (!published) {
          detachAgent?.()
          detachSession?.()
        }
      },
    }
  }

  private async disposeRuntime(): Promise<void> {
    this.abort.abort(new Error('agent-codex: runtime disposed'))
    await Promise.all([...this.live].map(dispose => dispose()))
    await this.host.dispose()
  }

  private ownedAgent(agent: Agent): CodexPrimaryAgent {
    if (!(agent instanceof CodexPrimaryAgent) || this.agentsByThread.get(agent.threadId) !== agent) {
      throw new Error(`agent-codex: agent "${agent.id}" is not owned by this runtime`)
    }
    return agent
  }

  private routeServerRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const threadId = params.threadId
    if (typeof threadId !== 'string' || threadId.length === 0) {
      return Promise.reject(new Error('agent-codex: app-server request has no thread identity'))
    }
    const agent = this.agentsByThread.get(threadId)
    if (agent === undefined) {
      return Promise.reject(new Error(`agent-codex: no live agent owns Codex thread "${threadId}"`))
    }
    return agent.handleServerRequest(method, params)
  }
}

export default CodexAgentRuntime
