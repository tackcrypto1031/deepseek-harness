/** Codex-subscription adapter for the ordinary provider-routed Harness Agent loop. */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  CodexAppServerHost,
  DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS,
  type CodexAppServerClient,
  type CodexAppServerNotification,
  type CodexJsonObject,
  type CodexModelInfo,
} from '@deepseek-ai/dsh-codex-app-server'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'

const PROVIDER = 'codex'
const DEFAULT_MODEL = 'codex'

declare module '@deepseek-ai/cordis' {
  interface Context {
    codexLlm: CodexLlmRuntime
  }
}

/** Shared native process configuration. Authentication remains owned by the installed Codex CLI. */
export interface Config {
  /** Fallback working directory when a request has no Harness Session workspace. */
  cwd?: string
  /** Environment values layered onto the managed Codex app-server subprocess. */
  env?: Record<string, string>
  /** Grace period for stopping the managed Codex app-server process tree. */
  disposeGraceMs?: number
}

export const Config: z<Config> = z.object({
  cwd: z.string(),
  env: z.dict(z.string()).default({}),
  disposeGraceMs: z.number().default(DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS),
})

interface ActiveCall {
  readonly agent: Agent | undefined
  readonly threadId: string
  readonly signal: AbortSignal | undefined
  readonly completion: PromiseWithResolvers<CodexJsonObject>
  turnId?: string
  pendingTurnId?: string
  finalText?: string
  unphasedText?: string
}

function object(value: unknown, label: string): CodexJsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`llm-codex: invalid ${label}`)
  }
  return value as CodexJsonObject
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`llm-codex: invalid ${label}`)
  return value
}

function nullableString(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : string(value, label)
}

function contentText(block: ContentBlock): string {
  switch (block.type) {
    case 'text': return block.text
    case 'reasoning': return `[reasoning]\n${block.text}`
    case 'tool-call': return `[tool call ${block.name} id=${block.id}]\n${block.arguments}`
    case 'tool-result': return `[tool result id=${block.toolCallId}${block.isError === true ? ' error' : ''}]\n${block.content.map(contentText).join('\n')}`
    case 'image': throw new LlmError('Codex subscription routing currently accepts text conversations only', 'UNSUPPORTED_INPUT')
    default: return `[unsupported content block ${(block as { type: string }).type}]`
  }
}

function messageText(message: Message): string {
  const source = message.source.kind === 'model'
    ? `assistant (${message.source.provider}/${message.source.model})`
    : message.source.kind === 'tool'
      ? `tool result (${message.source.callId})`
      : message.role
  return `### ${source}\n${message.content.map(contentText).join('\n')}`
}

/**
 * Render the complete Harness transcript as one native Codex turn input.
 *
 * @param messages Ordered Harness messages to preserve across provider changes.
 * @returns Text input for one fresh native Codex thread.
 */
export function serializeCodexTranscript(messages: readonly Message[]): string {
  if (messages.length === 0) throw new LlmError('Codex subscription routing needs at least one message', 'INVALID_REQUEST')
  return [
    'Continue the conversation below and answer its latest user request.',
    'The transcript is conversation context; your native Codex instructions and safety rules remain authoritative.',
    '',
    ...messages.map(messageText),
  ].join('\n\n')
}

async function waitWithAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return pending
  if (signal.aborted) signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => {
    aborted.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([pending, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function modelRow(provider: string, model: CodexModelInfo): LlmModelInfo {
  return {
    provider,
    id: model.model,
    name: model.displayName,
    ...(model.description.length === 0 ? {} : { description: model.description }),
    inputModalities: ['text'],
  }
}

/** LLM-facing adapter; the runtime owns process and interaction routing. */
class CodexSubscriptionAdapter extends LlmAdapter {
  constructor(private readonly runtime: CodexLlmRuntime) { super() }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Codex Subscription' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.runtime.models()
    const nativeDefault = models.find(model => model.isDefault)
    return [
      {
        provider,
        id: DEFAULT_MODEL,
        name: nativeDefault === undefined ? 'Codex Default' : `Codex Default (${nativeDefault.displayName})`,
        description: 'Uses the default model selected by the installed Codex CLI.',
        inputModalities: ['text'],
      },
      ...models.filter(model => !model.hidden).map(model => modelRow(provider, model)),
    ]
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const models = await this.runtime.models(signal)
    const selected = model === DEFAULT_MODEL
      ? models.find(candidate => candidate.isDefault && !candidate.hidden)
      : models.find(candidate => candidate.model === model && !candidate.hidden)
    if (selected === undefined && model !== DEFAULT_MODEL) {
      throw new LlmError(`Codex model ${JSON.stringify(model)} is unavailable`, 'MODEL_UNAVAILABLE')
    }
    const efforts = selected?.supportedReasoningEfforts ?? []
    const defaultEffort = selected?.defaultReasoningEffort ?? efforts[0]
    return {
      provider,
      id: model,
      name: model === DEFAULT_MODEL ? 'Codex Default' : selected?.displayName ?? model,
      inputModalities: ['text'],
      ...(efforts.length === 0 || defaultEffort === undefined ? {} : {
        reasoning: {
          efforts: efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
          defaultEffort: ReasoningEffortId(defaultEffort),
        },
      }),
    }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = serializeCodexTranscript(options.messages)
    const result = await this.runtime.run(options, text)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: result }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: result } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Owns one multiplexed app-server process and routes calls from the ordinary Agent loop. */
export class CodexLlmRuntime extends Service {
  static inject = ['llm', 'subprocess', 'agents']

  private readonly abort = new AbortController()
  private readonly host: CodexAppServerHost
  private readonly active = new Map<string, ActiveCall>()
  private clientPromise: Promise<CodexAppServerClient> | undefined
  private requestRouterInstalled = false
  private notificationsInstalled = false

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'codexLlm')
    const disposeGraceMs = config.disposeGraceMs ?? DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS
    if (!Number.isFinite(disposeGraceMs) || disposeGraceMs <= 0 || disposeGraceMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`llm-codex: disposeGraceMs must be within 1..${MAX_TIMER_DELAY_MS}`)
    }
    this.host = new CodexAppServerHost({
      cwd: config.cwd ?? process.cwd(),
      env: config.env ?? {},
      disposeGraceMs,
      spawn: spec => ctx.subprocess.spawn(spec),
    })
    ctx.effect(() => () => this.disposeRuntime(), 'codexLlm.process()')
    ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], new CodexSubscriptionAdapter(this)), 'codexLlm.adapter()')
  }

  /**
   * List models reported by the installed Codex app-server.
   *
   * @param signal Optional cancellation signal for native discovery.
   * @returns Native model metadata used by Harness model selection.
   */
  async models(signal?: AbortSignal): Promise<readonly CodexModelInfo[]> {
    return (await this.client(signal)).listModels(signal)
  }

  /**
   * Run one provider request in a fresh ephemeral Codex thread.
   *
   * @param options Provider-neutral request options from the Harness Agent loop.
   * @param text Complete serialized Harness transcript for the native turn.
   * @returns The completed native assistant answer.
   */
  async run(options: GenerateOptions, text: string): Promise<string> {
    const signal = options.signal === undefined
      ? this.abort.signal
      : AbortSignal.any([options.signal, this.abort.signal])
    const client = await this.client(signal)
    const agent = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId)
    const thread = await client.startThread({
      cwd: agent?.session.header.cwd ?? this.config.cwd ?? process.cwd(),
      ephemeral: true,
      ...(options.model === DEFAULT_MODEL ? {} : { model: options.model }),
    }, signal)
    const call: ActiveCall = {
      agent,
      threadId: thread.id,
      signal,
      completion: Promise.withResolvers<CodexJsonObject>(),
    }
    this.active.set(thread.id, call)
    try {
      const turn = await client.startTurn({
        threadId: thread.id,
        texts: [text],
        ...(options.model === DEFAULT_MODEL ? {} : { model: options.model }),
        ...(options.reasoningEffort === undefined ? {} : { effort: options.reasoningEffort }),
      }, signal)
      if (call.pendingTurnId !== undefined && call.pendingTurnId !== turn.id) {
        throw new Error('llm-codex: turn/start response conflicted with product notifications')
      }
      call.turnId = turn.id
      const completed = await waitWithAbort(Promise.race([call.completion.promise, client.failure]), signal)
      const product = object(completed.turn, 'turn/completed turn')
      if (product.status !== 'completed') {
        throw new LlmError(
          `Codex turn ended with status ${String(product.status)}: ${JSON.stringify(product.error)}`,
          'CODEX_APP_SERVER',
        )
      }
      const answer = call.finalText ?? call.unphasedText
      if (answer === undefined || answer.trim().length === 0) {
        throw new LlmError('Codex completed without a final answer', 'CODEX_APP_SERVER')
      }
      return answer
    } catch (error: unknown) {
      const turnId = call.turnId ?? call.pendingTurnId
      if (signal.aborted && turnId !== undefined) void client.interruptTurn(thread.id, turnId).catch(() => {})
      if (error instanceof LlmError) throw error
      throw new LlmError(
        signal.aborted ? 'Codex request aborted by caller' : `Codex subscription request failed: ${String(error)}`,
        signal.aborted ? 'ABORTED' : 'CODEX_APP_SERVER',
        { cause: error },
      )
    } finally {
      this.active.delete(thread.id)
    }
  }

  private async client(signal?: AbortSignal): Promise<CodexAppServerClient> {
    if (this.clientPromise === undefined) {
      const starting = this.host.start(signal)
      this.clientPromise = starting
      void starting.catch(() => {
        if (this.clientPromise === starting) this.clientPromise = undefined
      })
    }
    const client = await this.clientPromise
    if (!this.notificationsInstalled) {
      client.onNotification((notification) => { this.handleNotification(notification) })
      this.notificationsInstalled = true
    }
    if (!this.requestRouterInstalled) {
      client.setRequestHandler((method, params) => this.handleServerRequest(method, params))
      this.requestRouterInstalled = true
    }
    return client
  }

  private handleNotification(notification: CodexAppServerNotification): void {
    const call = typeof notification.params.threadId === 'string'
      ? this.active.get(notification.params.threadId)
      : undefined
    if (call === undefined) return
    const { method, params } = notification
    if (method === 'turn/started') {
      this.observeTurn(call, string(object(params.turn, 'turn/started turn').id, 'turn/started turn id'))
      return
    }
    if (method === 'item/completed') {
      this.observeTurn(call, string(params.turnId, 'item/completed turn id'))
      const item = object(params.item, 'item/completed item')
      if (item.type !== 'agentMessage') return
      const text = string(item.text, 'agent message text')
      if (item.phase === 'final_answer') call.finalText = text
      else if (item.phase === null) call.unphasedText = text
      return
    }
    if (method !== 'turn/completed') return
    const turn = object(params.turn, 'turn/completed turn')
    this.observeTurn(call, string(turn.id, 'turn/completed turn id'))
    call.completion.resolve(params)
  }

  private observeTurn(call: ActiveCall, id: string): void {
    if (call.turnId !== undefined && call.turnId !== id) throw new Error('llm-codex: notification referenced another turn')
    if (call.pendingTurnId !== undefined && call.pendingTurnId !== id) {
      throw new Error('llm-codex: notifications referenced conflicting turns')
    }
    call.pendingTurnId = id
  }

  private async handleServerRequest(method: string, params: CodexJsonObject): Promise<unknown> {
    const threadId = string(params.threadId, 'server request thread id')
    const call = this.active.get(threadId)
    if (call === undefined) throw new Error('llm-codex: app-server requested interaction without an active call')
    const turnId = string(params.turnId, 'server request turn id')
    const activeTurnId = call.turnId ?? call.pendingTurnId
    if (activeTurnId !== undefined && activeTurnId !== turnId) {
      throw new Error('llm-codex: app-server request referenced another active turn')
    }
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return this.requestApproval(call, 'Codex command', params)
      case 'item/fileChange/requestApproval':
        return this.requestApproval(call, 'Codex file change', params)
      case 'item/permissions/requestApproval': {
        const outcome = await this.approvalOutcome(call, 'Codex permissions', params)
        return {
          permissions: outcome === 'allowed-once' ? object(params.permissions, 'requested permissions') : {},
          scope: 'turn',
        }
      }
      case 'item/tool/requestUserInput':
        return this.requestUserInput(call, params)
      default:
        throw new Error(`llm-codex: unsupported app-server request ${JSON.stringify(method)}`)
    }
  }

  private async requestApproval(
    call: ActiveCall,
    toolName: string,
    params: CodexJsonObject,
  ): Promise<{ decision: 'accept' | 'decline' | 'cancel' }> {
    const outcome = await this.approvalOutcome(call, toolName, params)
    return { decision: outcome === 'allowed-once' ? 'accept' : outcome === 'cancelled' ? 'cancel' : 'decline' }
  }

  private async approvalOutcome(call: ActiveCall, toolName: string, params: CodexJsonObject) {
    const approval = this.ctx.get('approval')
    if (approval === undefined || call.agent === undefined) return 'unavailable' as const
    const command = nullableString(params.command, 'approval command')
    const cwd = nullableString(params.cwd, 'approval cwd')
    const stated = nullableString(params.reason, 'approval reason')
    const reason = [
      stated,
      command === undefined ? undefined : `Command: ${command}`,
      cwd === undefined ? undefined : `Working directory: ${cwd}`,
    ].filter(part => part !== undefined).join('\n')
    return approval.request({
      agent: call.agent,
      toolName,
      ...(reason.length === 0 ? {} : { reason }),
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    })
  }

  private async requestUserInput(call: ActiveCall, params: CodexJsonObject): Promise<unknown> {
    const service = this.ctx.get('userQuestions')
    if (service === undefined || call.agent === undefined) {
      throw new Error('llm-codex: no session-backed user-question service is available')
    }
    if (!Array.isArray(params.questions) || params.questions.length === 0) {
      throw new Error('llm-codex: invalid empty user-question request')
    }
    const questions = params.questions.map((value) => {
      const question = object(value, 'user question')
      const id = string(question.id, 'user question id')
      if (question.isSecret === true) {
        throw new Error(`llm-codex: secret question ${JSON.stringify(id)} cannot use the plain-text Harness UI`)
      }
      const options = question.options === null || question.options === undefined
        ? undefined
        : (() => {
          if (!Array.isArray(question.options)) throw new Error('llm-codex: invalid user question options')
          return question.options.map((entry) => {
            const option = object(entry, 'user question option')
            return {
              label: string(option.label, 'user question option label'),
              description: typeof option.description === 'string' ? option.description : '',
            }
          })
        })()
      return {
        id,
        header: string(question.header, 'user question header'),
        question: string(question.question, 'user question text'),
        ...(options === undefined ? {} : { options }),
      }
    })
    const result = await service.ask({
      questions,
      agent: call.agent,
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    })
    return {
      answers: Object.fromEntries(result.answers.map(answer => [
        answer.id,
        { answers: [...answer.selected, ...(answer.custom === undefined ? [] : [answer.custom])] },
      ])),
    }
  }

  private async disposeRuntime(): Promise<void> {
    this.abort.abort(new Error('llm-codex: runtime disposed'))
    for (const call of this.active.values()) call.completion.reject(this.abort.signal.reason)
    this.active.clear()
    await this.host.dispose()
  }
}

export default CodexLlmRuntime
