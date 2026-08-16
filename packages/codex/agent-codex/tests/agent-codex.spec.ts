import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import CodexAgentRuntime from '../src/index.ts'

type JsonObject = Record<string, unknown>

const temporaryRoots: string[] = []
afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true })
})

class ProtocolPeer {
  private buffer = ''
  private readonly frames: JsonObject[] = []
  private readonly wakeups = new Set<() => void>()

  constructor(input: PassThrough, private readonly output: PassThrough) {
    input.on('data', (chunk: Buffer | string) => {
      this.buffer += chunk.toString()
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (line.trim().length > 0) this.frames.push(JSON.parse(line) as JsonObject)
      }
      for (const wake of this.wakeups) wake()
      this.wakeups.clear()
    })
  }

  async nextMethod(method: string): Promise<JsonObject> {
    for (;;) {
      const index = this.frames.findIndex(frame => frame.method === method)
      if (index >= 0) return this.frames.splice(index, 1)[0]!
      await new Promise<void>((resolve) => { this.wakeups.add(resolve) })
    }
  }

  async nextResponse(id: string): Promise<JsonObject> {
    for (;;) {
      const index = this.frames.findIndex(frame => frame.id === id && frame.method === undefined)
      if (index >= 0) return this.frames.splice(index, 1)[0]!
      await new Promise<void>((resolve) => { this.wakeups.add(resolve) })
    }
  }

  send(...frames: readonly JsonObject[]): void {
    this.output.write(`${frames.map(frame => JSON.stringify(frame)).join('\n')}\n`)
  }

  respond(request: JsonObject, result: unknown): void {
    this.send({ id: request.id, result })
  }

  respondError(request: JsonObject, code: number, message: string): void {
    this.send({ id: request.id, error: { code, message } })
  }
}

interface FakeChild {
  readonly handle: SubprocessHandle
  readonly peer: ProtocolPeer
  readonly terminate: ReturnType<typeof vi.fn>
  readonly waitForExit: ReturnType<typeof vi.fn>
}

function fakeChild(): FakeChild {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const peer = new ProtocolPeer(stdin, stdout)
  let resolveDone!: (outcome: SubprocessOutcome) => void
  const done = new Promise<SubprocessOutcome>((resolve) => { resolveDone = resolve })
  let settled = false
  const settle = (): void => {
    if (settled) return
    settled = true
    resolveDone({ exitCode: 0, signal: null })
  }
  const terminate = vi.fn(settle)
  const waitForExit = vi.fn(async (): Promise<boolean> => {
    await done
    return true
  })
  return {
    peer,
    terminate,
    waitForExit,
    handle: {
      pid: 1234,
      stdin,
      stdout,
      stderr: undefined,
      collected: {},
      done,
      terminate,
      waitForExit,
    },
  }
}

async function boot(persistenceRoot?: string) {
  const ctx = new Context()
  await ctx.plugin(LocalSubprocessRuntime)
  const child = fakeChild()
  const spawn = vi.spyOn(ctx.subprocess, 'spawn').mockReturnValue(child.handle)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(CodexAgentRuntime, { cwd: process.cwd() })
  if (persistenceRoot !== undefined) {
    await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
  }
  return { ctx, child, spawn }
}

async function initialize(peer: ProtocolPeer): Promise<void> {
  const request = await peer.nextMethod('initialize')
  peer.respond(request, { userAgent: 'codex-cli 0.147.0' })
  await peer.nextMethod('initialized')
}

async function createAgent(
  ctx: Context,
  peer: ProtocolPeer,
  id = 'codex-session',
) {
  const creating = ctx.agents.create({
    sessionId: SessionId(id),
    meta: { cwd: process.cwd() },
  })
  await initialize(peer)
  const threadStart = await peer.nextMethod('thread/start')
  expect(threadStart.params).toMatchObject({ cwd: process.cwd(), ephemeral: false })
  peer.respond(threadStart, {
    thread: { id: `thread-${id}`, ephemeral: false },
    model: 'gpt-5.6',
  })
  return await creating
}

function completeTurn(
  peer: ProtocolPeer,
  turnStart: JsonObject,
  threadId: string,
  turnId: string,
  answer: string,
  deltas: readonly string[] = [],
): void {
  const frames: JsonObject[] = [
    { id: turnStart.id, result: { turn: { id: turnId } } },
  ]
  if (deltas.length > 0) {
    frames.push({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        startedAtMs: 1,
        item: { type: 'agentMessage', id: 'answer-item', text: '', phase: 'final_answer' },
      },
    })
    frames.push(...deltas.map(delta => ({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'answer-item', delta },
    })))
  }
  frames.push(
    {
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { type: 'agentMessage', text: answer, phase: 'final_answer' },
      },
    },
    {
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: turnId, status: 'completed', error: null },
      },
    },
  )
  peer.send(...frames)
}

describe('CodexAgentRuntime', () => {
  it('publishes only after a persistent thread exists and completes a text turn', async () => {
    const { ctx, child, spawn } = await boot()
    const handle = await createAgent(ctx, child.peer)
    expect(spawn).toHaveBeenCalledOnce()
    expect(handle.agent.options).toEqual({ provider: 'codex', model: 'gpt-5.6' })
    expect(handle.agent.session.events[0]).toMatchObject({
      type: 'codex/thread-linked',
      data: { threadId: 'thread-codex-session', protocolVersion: 1 },
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'hello Codex' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    expect(turnStart.params).toMatchObject({
      threadId: 'thread-codex-session',
      input: [{ type: 'text', text: 'hello Codex', text_elements: [] }],
      model: 'gpt-5.6',
    })
    completeTurn(
      child.peer,
      turnStart,
      'thread-codex-session',
      'turn-1',
      'hello from subscription',
      ['hello from ', 'subscription'],
    )
    await handle.agent.whenIdle()

    expect(handle.agent.session.events.map(event => event.type)).toEqual([
      'codex/thread-linked',
      'agent/inbox/spliced',
      'turn/start',
      'agent/inbox/spliced',
      'step/start',
      'user/message',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    expect(handle.agent.session.deriveMessages().map(message => message.content)).toEqual([
      [{ type: 'text', text: 'hello Codex' }],
      [{ type: 'text', text: 'hello from subscription' }],
    ])
    expect(handle.agent.session.events.find(event => event.type === 'assistant/message')?.sourceEventSeqs)
      .toEqual([6, 7])
    await handle.dispose()
    expect(child.terminate).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
    expect(child.terminate).toHaveBeenCalledOnce()
    expect(child.waitForExit).toHaveBeenCalledOnce()
  })

  it('shares one process while keeping thread notifications isolated', async () => {
    const { ctx, child, spawn } = await boot()
    const first = await createAgent(ctx, child.peer, 'first')
    const secondCreating = ctx.agents.create({
      sessionId: SessionId('second'),
      meta: { cwd: process.cwd() },
    })
    const secondThread = await child.peer.nextMethod('thread/start')
    child.peer.respond(secondThread, {
      thread: { id: 'thread-second', ephemeral: false },
      model: 'gpt-5.6',
    })
    const second = await secondCreating
    expect(spawn).toHaveBeenCalledOnce()

    first.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    }))
    const firstTurn = await child.peer.nextMethod('turn/start')
    child.peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread-second',
        turnId: 'alien',
        item: { type: 'agentMessage', text: 'wrong', phase: 'final_answer' },
      },
    })
    completeTurn(child.peer, firstTurn, 'thread-first', 'turn-first', 'right')
    await first.agent.whenIdle()
    expect(first.agent.session.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: 'right' }])

    await Promise.all([first.dispose(), second.dispose()])
    await ctx.fiber.dispose()
  })

  it('resumes the exact persisted Codex thread after a Harness restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-'))
    temporaryRoots.push(root)
    const first = await boot(root)
    const original = await createAgent(first.ctx, first.child.peer, 'persisted')
    await first.ctx.sessions.flush(original.agent.session)
    await first.ctx.fiber.dispose()

    const second = await boot(root)
    const starts: string[] = []
    second.ctx.on('agent/session-start', ({ source }) => void starts.push(source))
    const resuming = second.ctx.agents.resume({
      resumeSessionId: SessionId('persisted'),
      agentOptions: { model: 'gpt-5.6' },
    })
    await initialize(second.child.peer)
    const threadResume = await second.child.peer.nextMethod('thread/resume')
    expect(threadResume.params).toMatchObject({
      threadId: 'thread-persisted',
      cwd: process.cwd(),
      model: 'gpt-5.6',
    })
    second.child.peer.respond(threadResume, {
      thread: { id: 'thread-persisted', ephemeral: false },
      model: 'gpt-5.6',
    })
    const resumed = await resuming
    expect(starts).toEqual(['resume'])
    expect(resumed.agent.session.events.filter(event => event.type === 'codex/thread-linked')).toHaveLength(1)
    await second.ctx.fiber.dispose()
  })

  it('starts and links a Codex thread when a persisted Session is still blank', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-blank-'))
    temporaryRoots.push(root)
    const first = await boot(root)
    const blank = first.ctx.sessions.prepare(SessionId('persisted-blank'), {
      meta: { cwd: process.cwd() },
    })
    blank.append('session/title', {
      title: 'Blank session',
      messageSeqs: [],
      source: { kind: 'fallback' },
    })
    await first.ctx.sessionPersistence.create(blank.header)
    await first.ctx.sessionPersistence.append(blank.id, blank.events)
    await first.ctx.fiber.dispose()

    const second = await boot(root)
    const resuming = second.ctx.agents.resume({
      resumeSessionId: SessionId('persisted-blank'),
      agentOptions: { model: 'gpt-5.6' },
    })
    const protocol = (async () => {
      await initialize(second.child.peer)
      const threadStart = await second.child.peer.nextMethod('thread/start')
      expect(threadStart.params).toMatchObject({
        cwd: process.cwd(),
        ephemeral: false,
        model: 'gpt-5.6',
      })
      second.child.peer.respond(threadStart, {
        thread: { id: 'thread-persisted-blank', ephemeral: false },
        model: 'gpt-5.6',
      })
    })()
    let resumed: Awaited<typeof resuming> | undefined
    try {
      [resumed] = await Promise.all([resuming, protocol])
      expect(resumed.agent.session.events.filter(event => event.type === 'codex/thread-linked'))
        .toEqual([expect.objectContaining({
          data: { threadId: 'thread-persisted-blank', protocolVersion: 1 },
        })])
      await second.ctx.sessions.flush(resumed.agent.session)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('replaces a pre-turn link when Codex has not materialized its rollout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-no-rollout-'))
    temporaryRoots.push(root)
    const first = await boot(root)
    const original = await createAgent(first.ctx, first.child.peer, 'no-rollout')
    await first.ctx.sessions.flush(original.agent.session)
    await first.ctx.fiber.dispose()

    const second = await boot(root)
    const resuming = second.ctx.agents.resume({
      resumeSessionId: SessionId('no-rollout'),
      agentOptions: { model: 'gpt-5.6' },
    })
    await initialize(second.child.peer)
    const threadResume = await second.child.peer.nextMethod('thread/resume')
    expect(threadResume.params).toMatchObject({ threadId: 'thread-no-rollout' })
    second.child.peer.respondError(
      threadResume,
      -32600,
      'no rollout found for thread id thread-no-rollout',
    )
    const replacement = await second.child.peer.nextMethod('thread/start')
    second.child.peer.respond(replacement, {
      thread: { id: 'thread-no-rollout-replacement', ephemeral: false },
      model: 'gpt-5.6',
    })
    const resumed = await resuming
    expect(resumed.agent.session.events.filter(event => event.type === 'codex/thread-linked'))
      .toEqual([
        expect.objectContaining({ data: { threadId: 'thread-no-rollout', protocolVersion: 1 } }),
        expect.objectContaining({ data: { threadId: 'thread-no-rollout-replacement', protocolVersion: 1 } }),
      ])
    await second.ctx.fiber.dispose()
  })

  it('refuses to replace missing Codex context after a persisted turn has started', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-agent-codex-nonblank-'))
    temporaryRoots.push(root)
    const first = await boot(root)
    const nonblank = first.ctx.sessions.prepare(SessionId('persisted-nonblank'), {
      meta: { cwd: process.cwd() },
    })
    nonblank.append('turn/start', { turn: 1 })
    nonblank.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await first.ctx.sessionPersistence.create(nonblank.header)
    await first.ctx.sessionPersistence.append(nonblank.id, nonblank.events)
    await first.ctx.fiber.dispose()

    const second = await boot(root)
    await expect(second.ctx.agents.resume({ resumeSessionId: SessionId('persisted-nonblank') }))
      .rejects.toThrow('must contain exactly one codex/thread-linked event; found 0')
    expect(second.spawn).not.toHaveBeenCalled()
    await second.ctx.fiber.dispose()
  })

  it('steers an active Codex turn instead of opening a second turn', async () => {
    const { ctx, child } = await boot()
    const handle = await createAgent(ctx, child.peer, 'steer')
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'first request' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    child.peer.respond(turnStart, { turn: { id: 'turn-steer' } })
    handle.agent.steer(createUserMessage({
      content: [{ type: 'text', text: 'add this constraint' }],
      source: { kind: 'user' },
    }))
    const steer = await child.peer.nextMethod('turn/steer')
    expect(steer.params).toMatchObject({
      threadId: 'thread-steer',
      expectedTurnId: 'turn-steer',
      input: [{ type: 'text', text: 'add this constraint', text_elements: [] }],
    })
    child.peer.respond(steer, { turnId: 'turn-steer' })
    child.peer.send(
      {
        method: 'item/completed',
        params: {
          threadId: 'thread-steer',
          turnId: 'turn-steer',
          item: { type: 'agentMessage', text: 'combined', phase: 'final_answer' },
        },
      },
      {
        method: 'turn/completed',
        params: {
          threadId: 'thread-steer',
          turn: { id: 'turn-steer', status: 'completed', error: null },
        },
      },
    )
    await handle.agent.whenIdle()
    expect(handle.agent.session.deriveMessages().map(message => message.content)).toEqual([
      [{ type: 'text', text: 'first request' }],
      [{ type: 'text', text: 'add this constraint' }],
      [{ type: 'text', text: 'combined' }],
    ])
    await ctx.fiber.dispose()
  })

  it('interrupts and closes the Harness turn promptly on cancellation', async () => {
    const { ctx, child } = await boot()
    const handle = await createAgent(ctx, child.peer, 'cancel')
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'keep working' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    child.peer.send(
      { id: turnStart.id, result: { turn: { id: 'turn-cancel' } } },
      {
        method: 'turn/started',
        params: { threadId: 'thread-cancel', turn: { id: 'turn-cancel' } },
      },
    )
    await new Promise<void>(resolve => setImmediate(resolve))
    handle.agent.cancel({ kind: 'user' })
    const interrupt = await child.peer.nextMethod('turn/interrupt')
    expect(interrupt.params).toEqual({ threadId: 'thread-cancel', turnId: 'turn-cancel' })
    child.peer.respond(interrupt, {})
    await handle.agent.whenIdle()
    expect(handle.agent.session.events.findLast(event => event.type === 'turn/end')?.data.reason.kind)
      .toBe('aborted')
    await ctx.fiber.dispose()
  })

  it('routes Codex approvals and questions through the existing Harness interaction UI seams', async () => {
    const { ctx, child } = await boot()
    ctx.on('approval/request', () => Promise.resolve('allowed-once'))
    ctx.userQuestions.registerProvider({
      ask: request => Promise.resolve({
        answers: request.questions.map(question => ({ id: question.id, selected: ['Safe option'] })),
      }),
    })
    const handle = await createAgent(ctx, child.peer, 'interactions')
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'perform the task' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    child.peer.respond(turnStart, { turn: { id: 'turn-interactions' } })
    await new Promise<void>(resolve => setImmediate(resolve))

    child.peer.send({
      id: 'approval-request',
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-interactions',
        turnId: 'turn-interactions',
        itemId: 'command-1',
        command: 'pnpm test',
        cwd: process.cwd(),
        reason: 'Run verification',
      },
    })
    expect(await child.peer.nextResponse('approval-request')).toMatchObject({
      result: { decision: 'accept' },
    })
    expect(handle.agent.session.events.filter(event => event.type === 'approval/asked')).toHaveLength(1)
    expect(handle.agent.session.events.filter(event => event.type === 'approval/decided')).toHaveLength(1)

    child.peer.send({
      id: 'question-request',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread-interactions',
        turnId: 'turn-interactions',
        itemId: 'question-1',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [{
          id: 'choice',
          header: 'Choose',
          question: 'Which option?',
          isOther: true,
          isSecret: false,
          options: [{ label: 'Safe option', description: 'Continue safely.' }],
        }],
      },
    })
    expect(await child.peer.nextResponse('question-request')).toMatchObject({
      result: { answers: { choice: { answers: ['Safe option'] } } },
    })

    child.peer.send(
      {
        method: 'item/completed',
        params: {
          threadId: 'thread-interactions',
          turnId: 'turn-interactions',
          item: { type: 'agentMessage', text: 'done', phase: 'final_answer' },
        },
      },
      {
        method: 'turn/completed',
        params: {
          threadId: 'thread-interactions',
          turn: { id: 'turn-interactions', status: 'completed', error: null },
        },
      },
    )
    await handle.agent.whenIdle()
    await ctx.fiber.dispose()
  })

  it('projects reviewed Codex reasoning and native activity into existing conversation facts', async () => {
    const { ctx, child } = await boot()
    const handle = await createAgent(ctx, child.peer, 'activity')
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'inspect the repository' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    child.peer.respond(turnStart, { turn: { id: 'turn-activity' } })
    child.peer.send(
      {
        method: 'item/reasoning/summaryTextDelta',
        params: {
          threadId: 'thread-activity',
          turnId: 'turn-activity',
          itemId: 'reasoning-1',
          summaryIndex: 0,
          delta: 'Checking the package layout. ',
        },
      },
      {
        method: 'item/started',
        params: {
          threadId: 'thread-activity',
          turnId: 'turn-activity',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'rg --files',
            cwd: process.cwd(),
            status: 'inProgress',
          },
        },
      },
      {
        method: 'item/completed',
        params: {
          threadId: 'thread-activity',
          turnId: 'turn-activity',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'rg --files',
            cwd: process.cwd(),
            status: 'completed',
            aggregatedOutput: 'package.json\n',
            exitCode: 0,
            durationMs: 12,
          },
        },
      },
      {
        method: 'item/completed',
        params: {
          threadId: 'thread-activity',
          turnId: 'turn-activity',
          item: { type: 'agentMessage', id: 'answer-1', text: 'inspected', phase: 'final_answer' },
        },
      },
      {
        method: 'turn/completed',
        params: {
          threadId: 'thread-activity',
          turn: { id: 'turn-activity', status: 'completed', error: null },
        },
      },
    )
    await handle.agent.whenIdle()

    const reasoning = handle.agent.session.events.flatMap(event =>
      event.type === 'assistant/chunk' && event.data.chunk.type === 'reasoning-delta'
        ? [event.data.chunk]
        : []).at(0)
    expect(reasoning).toMatchObject({ text: 'Checking the package layout. ' })
    expect(handle.agent.session.events.find(event => event.type === 'tool/call')?.data).toMatchObject({
      callId: 'codex:command-1',
      name: 'codex.command',
    })
    const result = handle.agent.session.events.find(event => event.type === 'tool/result')
    expect(result?.data.message.content[0]).toMatchObject({
      type: 'tool-result',
      toolCallId: 'codex:command-1',
      isError: false,
    })
    expect(handle.agent.session.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: 'inspected' }])
    await ctx.fiber.dispose()
  })

  it('discovers subscription models and applies a runtime-owned choice to the next turn', async () => {
    const { ctx, child } = await boot()
    const handle = await createAgent(ctx, child.peer, 'models')
    const modelRow = {
      id: 'id-1',
      model: 'gpt-5.6-sol',
      displayName: 'GPT-5.6 Sol',
      description: 'Frontier coding model',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'high', description: 'Deeper' },
      ],
    }

    const catalogPending = ctx.agents.modelCatalog(handle.agent)
    const catalogRequest = await child.peer.nextMethod('model/list')
    child.peer.respond(catalogRequest, { data: [modelRow], nextCursor: null })
    await expect(catalogPending).resolves.toMatchObject({
      current: { provider: 'codex', model: 'gpt-5.6' },
      groups: [{ id: 'codex', models: [{ id: 'gpt-5.6-sol' }] }],
    })

    const selecting = ctx.agents.selectRuntimeModel(handle.agent, {
      provider: 'codex',
      model: 'gpt-5.6-sol',
      reasoningEffort: ReasoningEffortId('high'),
    })
    const selectionRequest = await child.peer.nextMethod('model/list')
    child.peer.respond(selectionRequest, { data: [modelRow], nextCursor: null })
    await expect(selecting).resolves.toEqual({
      provider: 'codex',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'high',
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'use the selected model' }],
      source: { kind: 'user' },
    }))
    const turnStart = await child.peer.nextMethod('turn/start')
    expect(turnStart.params).toMatchObject({
      threadId: 'thread-models',
      model: 'gpt-5.6-sol',
      effort: 'high',
    })
    completeTurn(child.peer, turnStart, 'thread-models', 'turn-models', 'selected')
    await handle.agent.whenIdle()
    await ctx.fiber.dispose()
  })

  it('archives an unpublished thread when setup rejects', async () => {
    const { ctx, child } = await boot()
    const creating = ctx.agents.create({
      sessionId: SessionId('setup-failure'),
      meta: { cwd: process.cwd() },
      setup: () => { throw new Error('setup failed') },
    })
    await initialize(child.peer)
    const threadStart = await child.peer.nextMethod('thread/start')
    child.peer.respond(threadStart, {
      thread: { id: 'thread-failed', ephemeral: false },
      model: 'gpt-5.6',
    })
    const archive = await child.peer.nextMethod('thread/archive')
    expect(archive.params).toEqual({ threadId: 'thread-failed' })
    child.peer.respond(archive, {})
    await expect(creating).rejects.toThrow('setup failed')
    expect(ctx.agents.get(SessionId('setup-failure'))).toBeUndefined()
    expect(ctx.sessions.get(SessionId('setup-failure'))).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('rejects seeded creation before starting the product', async () => {
    const { ctx, spawn } = await boot()
    await expect(ctx.agents.create({
      sessionId: SessionId('seeded'),
      seed: [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }],
    })).rejects.toThrow('native Codex thread fork')
    expect(spawn).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})
