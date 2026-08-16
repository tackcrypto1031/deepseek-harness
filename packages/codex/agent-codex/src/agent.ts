/** Primary Agent implementation driven by one persisted Codex thread. */

import type { Context } from '@deepseek-ai/cordis'
import {
  Inbox,
  agentEvents,
  type Agent,
  type AgentCancelCause,
  type AgentOptions,
  type AgentStatus,
  type CancelOptions,
  type InboxTarget,
  type ModelSelection,
} from '@deepseek-ai/dsh-agent'
import type {
  CodexAppServerClient,
  CodexAppServerNotification,
  CodexJsonObject,
} from '@deepseek-ai/dsh-codex-app-server'
import {
  CallId,
  ReasoningEffortId,
  createAssistantMessage,
  createToolResultMessage,
  errorChain,
} from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | { kind: 'maintenance'; abort: AbortController; lastTurn: number; wakeRequested: boolean }
  | { kind: 'running'; abort: AbortController; turn: number; wakeRequested: boolean }

interface ActiveProductTurn {
  readonly harnessTurn: number
  readonly step: number
  readonly model: string
  readonly reasoningEffort?: string
  readonly completion: PromiseWithResolvers<CodexJsonObject>
  productTurnId?: string
  pendingProductTurnId?: string
  finalText?: string
  unphasedText?: string
  readonly itemPhases: Map<string, 'commentary' | 'final_answer' | null>
  readonly pendingDeltas: Map<string, string[]>
  readonly chunkSeqs: number[]
  readonly projectedItems: Set<string>
  readonly settledItems: Set<string>
  steering: Promise<void>
}

interface ProjectedItem {
  readonly id: string
  readonly name: string
  readonly arguments: string
  readonly result: string
  readonly isError: boolean
}

const MAX_PROJECTED_JSON_CHARS = 32_000

function jsonProjection(value: unknown): string {
  const encoded = JSON.stringify(value ?? null)
  if (encoded.length <= MAX_PROJECTED_JSON_CHARS) return encoded
  return JSON.stringify({
    truncated: true,
    originalChars: encoded.length,
    preview: encoded.slice(0, MAX_PROJECTED_JSON_CHARS),
  })
}

function optionalField(source: CodexJsonObject, key: string): unknown {
  const value = source[key]
  return value === undefined ? null : value
}

function itemLabel(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : 'unknown'
}

/** Translate only reviewed app-server item kinds into provider-neutral UI/audit facts. */
function projectItem(item: CodexJsonObject): ProjectedItem | undefined {
  const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
  if (id === undefined) return undefined
  const status = optionalField(item, 'status')
  switch (item.type) {
    case 'commandExecution': {
      const exitCode = optionalField(item, 'exitCode')
      return {
        id,
        name: 'codex.command',
        arguments: jsonProjection({ command: optionalField(item, 'command'), cwd: optionalField(item, 'cwd') }),
        result: jsonProjection({
          status,
          exitCode,
          durationMs: optionalField(item, 'durationMs'),
          output: optionalField(item, 'aggregatedOutput'),
        }),
        isError: status === 'failed' || (typeof exitCode === 'number' && exitCode !== 0),
      }
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.map((change) => {
        if (change === null || typeof change !== 'object' || Array.isArray(change)) return { invalid: true }
        const row = change as CodexJsonObject
        return { path: optionalField(row, 'path'), kind: optionalField(row, 'kind') }
      }) : []
      return {
        id,
        name: 'codex.file-change',
        arguments: jsonProjection({ changes }),
        result: jsonProjection({ status, changes }),
        isError: status === 'failed' || status === 'declined',
      }
    }
    case 'mcpToolCall':
      return {
        id,
        name: `codex.mcp.${itemLabel(item.server)}.${itemLabel(item.tool)}`,
        arguments: jsonProjection(optionalField(item, 'arguments')),
        result: jsonProjection({ status, result: optionalField(item, 'result'), error: optionalField(item, 'error') }),
        isError: status === 'failed' || (item.error !== undefined && item.error !== null),
      }
    case 'dynamicToolCall':
      return {
        id,
        name: `codex.tool.${itemLabel(item.tool)}`,
        arguments: jsonProjection(optionalField(item, 'arguments')),
        result: jsonProjection({ status, result: optionalField(item, 'result'), error: optionalField(item, 'error') }),
        isError: status === 'failed' || (item.error !== undefined && item.error !== null),
      }
    case 'webSearch':
      return {
        id,
        name: 'codex.web-search',
        arguments: jsonProjection({ query: optionalField(item, 'query'), action: optionalField(item, 'action') }),
        result: jsonProjection({ status }),
        isError: status === 'failed',
      }
    case 'imageView':
      return {
        id,
        name: 'codex.image-view',
        arguments: jsonProjection({ path: optionalField(item, 'path') }),
        result: jsonProjection({ status }),
        isError: status === 'failed',
      }
    default:
      return undefined
  }
}

function object(value: unknown, label: string): CodexJsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`agent-codex: invalid ${label}`)
  }
  return value as CodexJsonObject
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`agent-codex: invalid ${label}`)
  }
  return value
}

function nullableString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  return string(value, label)
}

function textInput(messages: readonly UserMessage[]): string[] {
  const texts: string[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'text') {
        throw new Error(`agent-codex: unsupported user content block ${JSON.stringify(block.type)}`)
      }
      texts.push(block.text)
    }
  }
  if (texts.length === 0 || texts.every(text => text.trim().length === 0)) {
    throw new Error('agent-codex: user turn must contain nonblank text')
  }
  return texts
}

async function waitWithAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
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

/** One live Harness Agent bound to one non-ephemeral Codex thread. */
export class CodexPrimaryAgent implements Agent {
  readonly inbox: Inbox
  /** Agent-local Cordis scope that owns interaction and event effects. */
  readonly scope: Scope
  readonly ctx: Context
  private readonly dispatch
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()
  private activeProductTurn: ActiveProductTurn | undefined
  private readonly detachNotification: () => void
  private selectedModel: string
  private selectedReasoningEffort: string | undefined

  constructor(
    private readonly runtimeCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    private readonly client: CodexAppServerClient,
    readonly threadId: string,
  ) {
    this.dispatch = agentEvents(runtimeCtx, this)
    this.selectedModel = options.model ?? 'codex'
    this.selectedReasoningEffort = options.reasoningEffort
    this.inbox = new Inbox(session, {
      inserted: (message) => { this.dispatch.emit('agent/inbox/inserted', { message }) },
      discarded: (message) => { this.dispatch.emit('agent/inbox/discarded', { message }) },
      claimed: (message, turn) => { this.dispatch.emit('agent/inbox/claimed', { message, turn }) },
    })
    const lastTurn = session.events.findLast(event => event.type === 'turn/start')?.data.turn ?? 0
    this.phase = { kind: 'idle', lastTurn }
    this.scope = createScope(runtimeCtx, this)
    this.ctx = this.scope.ctx.extend({ agent: this })
    this.detachNotification = client.onNotification((notification) => { this.handleNotification(notification) })
  }

  get status(): AgentStatus {
    return this.phase.kind === 'running' ? 'running' : 'idle'
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const resolvedTarget = wakeup && this.phase.kind === 'running' && this.phase.abort.signal.aborted
      ? 'next-turn'
      : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver()
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  steer(message: UserMessage): void {
    if (this.phase.kind !== 'running') {
      this.followup(message)
      return
    }
    this.send(message, 'next-step', true)
    this.scheduleSteering()
  }

  inject(message: UserMessage): void {
    if (this.phase.kind !== 'running') {
      this.send(message, 'next-turn', false)
      return
    }
    this.send(message, 'next-step', false)
    this.scheduleSteering()
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (!options.keepInbox) this.inbox.clear()
    if (this.phase.kind === 'idle') return
    this.phase.abort.abort(cause)
    const active = this.activeProductTurn
    const productTurnId = active?.productTurnId ?? active?.pendingProductTurnId
    if (productTurnId !== undefined) {
      void this.client.interruptTurn(this.threadId, productTurnId).catch(() => {})
    }
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.phase = maintenance
    this.activityDone = done.promise
    return (async () => {
      try {
        return await task(maintenance.abort.signal)
      } finally {
        this.phase = { kind: 'idle', lastTurn: maintenance.lastTurn }
        done.resolve()
        if (maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    })()
  }

  /** Detach product notifications after the driver has reached quiescence. */
  detach(): void {
    this.detachNotification()
  }

  /**
   * Route one app-server interaction request through this exact live agent.
   * @param method - recognized app-server request method.
   * @param params - normalized request object carrying thread and turn identity.
   * @returns the protocol response produced by Harness approval or question services.
   */
  async handleServerRequest(method: string, params: CodexJsonObject): Promise<unknown> {
    const active = this.activeProductTurn
    if (active === undefined || this.phase.kind !== 'running') {
      throw new Error('agent-codex: app-server requested interaction without an active turn')
    }
    const requestTurnId = string(params.turnId, 'server request turn id')
    const activeTurnId = active.productTurnId ?? active.pendingProductTurnId
    if (activeTurnId !== undefined && requestTurnId !== activeTurnId) {
      throw new Error('agent-codex: app-server request referenced another active turn')
    }
    const signal = this.phase.abort.signal
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return this.requestApproval('Codex command', params, signal)
      case 'item/fileChange/requestApproval':
        return this.requestApproval('Codex file change', params, signal)
      case 'item/permissions/requestApproval': {
        const outcome = await this.approvalOutcome('Codex permissions', params, signal)
        const permissions = outcome === 'allowed-once'
          ? object(params.permissions, 'requested permission profile')
          : {}
        return { permissions, scope: 'turn' }
      }
      case 'item/tool/requestUserInput':
        return this.requestUserInput(params, signal)
      default:
        throw new Error(`agent-codex: unsupported app-server request ${JSON.stringify(method)}`)
    }
  }

  /**
   * Current Codex model values used by the next turn.
   * @returns the provider-neutral current model selection.
   */
  modelSelection(): ModelSelection {
    return {
      provider: 'codex',
      model: this.selectedModel,
      ...this.selectedReasoningEffort === undefined
        ? {}
        : { reasoningEffort: ReasoningEffortId(this.selectedReasoningEffort) },
    }
  }

  /**
   * Atomically replace the model values captured by the next turn.
   * @param model - visible Codex model slug already validated by the runtime.
   * @param reasoningEffort - optional Codex-supported reasoning effort.
   */
  selectModel(model: string, reasoningEffort?: string): void {
    this.selectedModel = model
    this.selectedReasoningEffort = reasoningEffort
  }

  private setPhase(next: Phase): void {
    const previous = this.status
    this.phase = next
    if (this.status !== previous) this.dispatch.emit('agent/status', { status: this.status })
  }

  private wakeDriver(): void {
    if (this.phase.kind !== 'idle') {
      this.phase.wakeRequested = true
      return
    }
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      wakeRequested: false,
    })
    void this.runtimeCtx.agents.withInitiator(this, () => this.drive()).then(done.resolve, done.reject)
  }

  private async drive(): Promise<void> {
    try {
      while (this.inbox.hasPending) await this.runTurn()
    } catch {
      // Each turn reports and records its own failure before this boundary.
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async runTurn(): Promise<void> {
    if (this.phase.kind !== 'running') throw new Error('agent-codex: turn outside running phase')
    const phase = this.phase
    const signal = phase.abort.signal
    signal.throwIfAborted()
    const turn = phase.turn + 1
    phase.turn = turn
    this.session.append('turn/start', { turn })
    let reason: TurnEndReason = { kind: 'completed' }
    let stepOpened = false
    try {
      const messages = this.inbox.claim('next-turn', turn)
      if (messages.length === 0) return
      const step = 1
      this.session.append('step/start', { turn, step })
      stepOpened = true
      for (const message of messages) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }
      const active: ActiveProductTurn = {
        harnessTurn: turn,
        step,
        model: this.selectedModel,
        ...this.selectedReasoningEffort === undefined
          ? {}
          : { reasoningEffort: this.selectedReasoningEffort },
        completion: Promise.withResolvers<CodexJsonObject>(),
        itemPhases: new Map(),
        pendingDeltas: new Map(),
        chunkSeqs: [],
        projectedItems: new Set(),
        settledItems: new Set(),
        steering: Promise.resolve(),
      }
      this.activeProductTurn = active
      const productTurn = await this.client.startTurn({
        threadId: this.threadId,
        texts: textInput(messages),
        model: active.model,
        ...active.reasoningEffort === undefined ? {} : { effort: active.reasoningEffort },
      }, signal)
      if (active.pendingProductTurnId !== undefined && active.pendingProductTurnId !== productTurn.id) {
        throw new Error('agent-codex: turn/start response conflicted with product notifications')
      }
      active.productTurnId = productTurn.id
      this.scheduleSteering()
      const completed = await waitWithAbort(
        Promise.race([active.completion.promise, this.client.failure]),
        signal,
      )
      await active.steering
      signal.throwIfAborted()
      const product = object(completed.turn, 'turn/completed turn')
      if (product.status !== 'completed') {
        throw new Error(`agent-codex: Codex turn ended with status ${String(product.status)}: ${JSON.stringify(product.error)}`)
      }
      const text = active.finalText ?? active.unphasedText
      if (text === undefined || text.trim().length === 0) {
        throw new Error('agent-codex: Codex completed without a final answer')
      }
      const message = createAssistantMessage({
        content: [{ type: 'text', text }],
        source: {
          provider: 'codex',
          model: active.model,
        },
      })
      this.session.append('assistant/message', { turn, step, message }, {
        surfaceOp: 'append',
        ...active.chunkSeqs.length === 0 ? {} : { sourceEventSeqs: active.chunkSeqs },
      })
    } catch (error: unknown) {
      if (signal.aborted) {
        reason = { kind: 'aborted', reason: signal.reason as AgentCancelCause }
      } else {
        reason = { kind: 'error', error: { message: errorChain(error), code: 'CODEX_APP_SERVER' } }
      }
      this.dispatch.emit('agent/error', { turn, step: stepOpened ? 1 : 0, error })
      throw error
    } finally {
      this.activeProductTurn = undefined
      if (stepOpened) this.session.append('step/end', { turn, step: 1 })
      this.session.append('turn/end', { turn, reason })
    }
  }

  private handleNotification(notification: CodexAppServerNotification): void {
    const { method, params } = notification
    if (params.threadId !== this.threadId) return
    const active = this.activeProductTurn
    if (active === undefined) return
    if (method === 'turn/started') {
      const turn = object(params.turn, 'turn/started turn')
      this.observeProductTurn(active, string(turn.id, 'turn/started turn id'))
      return
    }
    if (method === 'item/started') {
      const id = string(params.turnId, 'item/started turn id')
      this.observeProductTurn(active, id)
      const item = object(params.item, 'item/started item')
      if (item.type !== 'agentMessage') {
        this.appendProjectedItemStart(active, item)
        return
      }
      const itemId = string(item.id, 'item/started agent message id')
      const phase = item.phase
      if (phase !== null && phase !== 'commentary' && phase !== 'final_answer') {
        throw new Error(`agent-codex: unknown agent message phase ${JSON.stringify(phase)}`)
      }
      active.itemPhases.set(itemId, phase)
      const pending = active.pendingDeltas.get(itemId)
      active.pendingDeltas.delete(itemId)
      if (phase !== 'commentary' && pending !== undefined) {
        for (const delta of pending) this.appendTextDelta(active, delta)
      }
      return
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      const id = string(params.turnId, 'reasoning summary delta turn id')
      this.observeProductTurn(active, id)
      if (typeof params.delta !== 'string') {
        throw new Error('agent-codex: invalid reasoning summary delta')
      }
      this.appendReasoningDelta(active, params.delta)
      return
    }
    if (method === 'item/agentMessage/delta') {
      const id = string(params.turnId, 'agent message delta turn id')
      this.observeProductTurn(active, id)
      const itemId = string(params.itemId, 'agent message delta item id')
      const delta = typeof params.delta === 'string'
        ? params.delta
        : (() => { throw new Error('agent-codex: invalid agent message delta') })()
      const phase = active.itemPhases.get(itemId)
      if (phase === undefined) {
        const pending = active.pendingDeltas.get(itemId) ?? []
        pending.push(delta)
        active.pendingDeltas.set(itemId, pending)
      } else if (phase !== 'commentary') {
        this.appendTextDelta(active, delta)
      }
      return
    }
    if (method === 'item/completed') {
      const id = string(params.turnId, 'item/completed turn id')
      this.observeProductTurn(active, id)
      const item = object(params.item, 'item/completed item')
      if (item.type !== 'agentMessage') {
        this.appendProjectedItemResult(active, item)
        return
      }
      const text = typeof item.text === 'string'
        ? item.text
        : (() => { throw new Error('agent-codex: invalid agent message text') })()
      if (item.phase === 'final_answer') active.finalText = text
      else if (item.phase === null) active.unphasedText = text
      else if (item.phase !== 'commentary') {
        throw new Error(`agent-codex: unknown agent message phase ${JSON.stringify(item.phase)}`)
      }
      return
    }
    if (method !== 'turn/completed') return
    const turn = object(params.turn, 'turn/completed turn')
    this.observeProductTurn(active, string(turn.id, 'turn/completed turn id'))
    active.completion.resolve(params)
  }

  private observeProductTurn(active: ActiveProductTurn, id: string): void {
    if (active.productTurnId !== undefined && active.productTurnId !== id) {
      throw new Error('agent-codex: notification referenced another active turn')
    }
    if (active.pendingProductTurnId !== undefined && active.pendingProductTurnId !== id) {
      throw new Error('agent-codex: notifications referenced conflicting active turns')
    }
    active.pendingProductTurnId = id
  }

  private appendTextDelta(active: ActiveProductTurn, text: string): void {
    if (text.length === 0) return
    const event = this.session.append('assistant/chunk', {
      turn: active.harnessTurn,
      step: active.step,
      chunk: { type: 'text-delta', index: 0, text },
    })
    active.chunkSeqs.push(event.seq)
  }

  private appendReasoningDelta(active: ActiveProductTurn, text: string): void {
    if (text.length === 0) return
    const event = this.session.append('assistant/chunk', {
      turn: active.harnessTurn,
      step: active.step,
      chunk: { type: 'reasoning-delta', index: 0, text },
    })
    active.chunkSeqs.push(event.seq)
  }

  private appendProjectedItemStart(active: ActiveProductTurn, item: CodexJsonObject): void {
    const projected = projectItem(item)
    if (projected === undefined || active.projectedItems.has(projected.id)) return
    this.session.append('tool/call', {
      turn: active.harnessTurn,
      step: active.step,
      callId: CallId(`codex:${projected.id}`),
      name: projected.name,
      arguments: projected.arguments,
    })
    active.projectedItems.add(projected.id)
  }

  private appendProjectedItemResult(active: ActiveProductTurn, item: CodexJsonObject): void {
    const projected = projectItem(item)
    if (projected === undefined || active.settledItems.has(projected.id)) return
    this.appendProjectedItemStart(active, item)
    const callId = CallId(`codex:${projected.id}`)
    this.session.append('tool/result', {
      turn: active.harnessTurn,
      step: active.step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: projected.result }],
        isError: projected.isError,
      }),
      ...projected.isError ? { error: { name: 'CodexToolError', code: 'CODEX_TOOL_FAILED' } } : {},
    }, { surfaceOp: 'append' })
    active.settledItems.add(projected.id)
  }

  private scheduleSteering(): void {
    const active = this.activeProductTurn
    if (active?.productTurnId === undefined) return
    const productTurnId = active.productTurnId
    active.steering = active.steering.then(async () => {
      const messages = this.inbox.claim('next-step', active.harnessTurn)
      if (messages.length === 0) return
      for (const message of messages) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }
      await this.client.steerTurn(
        this.threadId,
        productTurnId,
        textInput(messages),
        this.phase.kind === 'running' ? this.phase.abort.signal : undefined,
      )
    }).catch((error: unknown) => {
      active.completion.reject(error)
    })
  }

  private async requestApproval(
    toolName: string,
    params: CodexJsonObject,
    signal: AbortSignal,
  ): Promise<{ decision: 'accept' | 'decline' | 'cancel' }> {
    const outcome = await this.approvalOutcome(toolName, params, signal)
    return {
      decision: outcome === 'allowed-once'
        ? 'accept'
        : outcome === 'cancelled'
          ? 'cancel'
          : 'decline',
    }
  }

  private async approvalOutcome(
    toolName: string,
    params: CodexJsonObject,
    signal: AbortSignal,
  ) {
    const approval = this.runtimeCtx.get('approval')
    if (approval === undefined) return 'unavailable' as const
    const command = nullableString(params.command, 'approval command')
    const cwd = nullableString(params.cwd, 'approval cwd')
    const stated = nullableString(params.reason, 'approval reason')
    const reason = [stated, command === undefined ? undefined : `Command: ${command}`, cwd === undefined ? undefined : `Working directory: ${cwd}`]
      .filter(part => part !== undefined)
      .join('\n')
    return approval.request({
      agent: this,
      toolName,
      ...reason.length === 0 ? {} : { reason },
      signal,
    })
  }

  private async requestUserInput(params: CodexJsonObject, signal: AbortSignal): Promise<unknown> {
    const service = this.runtimeCtx.get('userQuestions')
    if (service === undefined) throw new Error('agent-codex: no user-question service is configured')
    if (!Array.isArray(params.questions) || params.questions.length === 0) {
      throw new Error('agent-codex: invalid empty user-question request')
    }
    const questions = params.questions.map((value) => {
      const question = object(value, 'user question')
      const id = string(question.id, 'user question id')
      if (question.isSecret === true) {
        throw new Error(`agent-codex: secret user question ${JSON.stringify(id)} cannot use the plain-text Harness UI`)
      }
      const options = question.options === null || question.options === undefined
        ? undefined
        : (() => {
          if (!Array.isArray(question.options)) throw new Error('agent-codex: invalid user question options')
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
        ...options === undefined ? {} : { options },
      }
    })
    const result = await service.ask({ questions, agent: this, signal })
    return {
      answers: Object.fromEntries(result.answers.map(answer => [
        answer.id,
        { answers: [...answer.selected, ...answer.custom === undefined ? [] : [answer.custom]] },
      ])),
    }
  }
}
