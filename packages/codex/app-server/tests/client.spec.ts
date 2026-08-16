import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import {
  CodexAppServerClient,
  CodexAppServerHost,
  codexAppServerArgv,
  DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS,
} from '../src/index.ts'

type JsonObject = Record<string, unknown>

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

  async nextResponse(id: unknown): Promise<JsonObject> {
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
}

function fixture(): {
  readonly client: CodexAppServerClient
  readonly peer: ProtocolPeer
  readonly input: PassThrough
  readonly output: PassThrough
} {
  const input = new PassThrough()
  const output = new PassThrough()
  return {
    client: new CodexAppServerClient(input, output),
    peer: new ProtocolPeer(output, input),
    input,
    output,
  }
}

interface FakeChild {
  readonly handle: SubprocessHandle
  readonly peer: ProtocolPeer
  readonly terminate: ReturnType<typeof vi.fn>
  readonly waitForExit: ReturnType<typeof vi.fn>
  readonly settle: (outcome?: SubprocessOutcome) => void
}

function fakeChild(exitOnTerminate = true): FakeChild {
  const fromChild = new PassThrough()
  const toChild = new PassThrough()
  const peer = new ProtocolPeer(toChild, fromChild)
  let settled = false
  let resolveDone!: (outcome: SubprocessOutcome) => void
  const done = new Promise<SubprocessOutcome>((resolve) => { resolveDone = resolve })
  const settle = (outcome: SubprocessOutcome = { exitCode: 0, signal: null }): void => {
    if (settled) return
    settled = true
    resolveDone(outcome)
  }
  const terminate = vi.fn(() => {
    if (exitOnTerminate) settle()
  })
  const waitForExit = vi.fn(async (): Promise<boolean> => {
    await done
    return true
  })
  return {
    peer,
    terminate,
    waitForExit,
    settle,
    handle: {
      pid: 1234,
      stdin: toChild,
      stdout: fromChild,
      stderr: undefined,
      collected: {},
      done,
      terminate,
      waitForExit,
    },
  }
}

async function initialized() {
  const result = fixture()
  result.client.start()
  const pending = result.client.initialize()
  const request = await result.peer.nextMethod('initialize')
  expect(request.params).toMatchObject({
    clientInfo: { name: 'deepseek-harness' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  })
  result.peer.respond(request, { userAgent: 'codex-cli 0.147.0' })
  await pending
  expect(await result.peer.nextMethod('initialized')).toMatchObject({ method: 'initialized' })
  return result
}

describe('CodexAppServerClient', () => {
  it('creates persistent and ephemeral threads and resumes the exact identity', async () => {
    const { client, peer } = await initialized()
    const persistent = client.startThread({ cwd: 'C:\\work', ephemeral: false, model: 'gpt-5.6' })
    const start = await peer.nextMethod('thread/start')
    expect(start.params).toEqual({ cwd: 'C:\\work', ephemeral: false, model: 'gpt-5.6' })
    peer.respond(start, { thread: { id: 'thread-1', ephemeral: false } })
    await expect(persistent).resolves.toEqual({ id: 'thread-1', ephemeral: false, model: undefined })

    const resumed = client.resumeThread('thread-1', { cwd: 'C:\\work' })
    const resume = await peer.nextMethod('thread/resume')
    expect(resume.params).toEqual({ threadId: 'thread-1', cwd: 'C:\\work' })
    peer.respond(resume, { thread: { id: 'thread-1', ephemeral: false } })
    await expect(resumed).resolves.toEqual({ id: 'thread-1', ephemeral: false, model: undefined })
    client.close()
  })

  it('rejects a conflicting resume and malformed thread responses', async () => {
    const { client, peer } = await initialized()
    const resumed = client.resumeThread('thread-1')
    const resume = await peer.nextMethod('thread/resume')
    peer.respond(resume, { thread: { id: 'thread-2', ephemeral: false } })
    await expect(resumed).rejects.toThrow('conflicting thread id')

    const started = client.startThread({ cwd: 'C:\\work', ephemeral: false })
    const start = await peer.nextMethod('thread/start')
    peer.respond(start, { thread: { id: '', ephemeral: false } })
    await expect(started).rejects.toThrow('thread/start thread id')
    client.close()
  })

  it('starts, steers, interrupts, and archives exact thread and turn ids', async () => {
    const { client, peer } = await initialized()
    const started = client.startTurn({
      threadId: 'thread-1',
      texts: ['one', 'two'],
      model: 'gpt-5.6',
      effort: 'high',
    })
    const turnStart = await peer.nextMethod('turn/start')
    expect(turnStart.params).toEqual({
      threadId: 'thread-1',
      input: [
        { type: 'text', text: 'one', text_elements: [] },
        { type: 'text', text: 'two', text_elements: [] },
      ],
      model: 'gpt-5.6',
      effort: 'high',
    })
    peer.respond(turnStart, { turn: { id: 'turn-1' } })
    await expect(started).resolves.toEqual({ id: 'turn-1' })

    const steering = client.steerTurn('thread-1', 'turn-1', ['adjust'])
    const steer = await peer.nextMethod('turn/steer')
    expect(steer.params).toMatchObject({ threadId: 'thread-1', expectedTurnId: 'turn-1' })
    peer.respond(steer, { turnId: 'turn-1' })
    await steering

    const interrupting = client.interruptTurn('thread-1', 'turn-1')
    const interrupt = await peer.nextMethod('turn/interrupt')
    peer.respond(interrupt, {})
    await interrupting

    const archiving = client.archiveThread('thread-1')
    const archive = await peer.nextMethod('thread/archive')
    peer.respond(archive, {})
    await archiving
    client.close()
  })

  it('paginates and validates provider model rows', async () => {
    const { client, peer } = await initialized()
    const listing = client.listModels()
    const first = await peer.nextMethod('model/list')
    expect(first.params).toEqual({})
    peer.respond(first, {
      data: [{
        id: 'id-1',
        model: 'gpt-5.6',
        displayName: 'GPT-5.6',
        description: 'Frontier model',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'medium', description: 'Balanced' },
          { reasoningEffort: 'high', description: 'Deeper' },
        ],
      }],
      nextCursor: 'next',
    })
    const second = await peer.nextMethod('model/list')
    expect(second.params).toEqual({ cursor: 'next' })
    peer.respond(second, { data: [], nextCursor: null })
    await expect(listing).resolves.toEqual([{
      id: 'id-1',
      model: 'gpt-5.6',
      displayName: 'GPT-5.6',
      description: 'Frontier model',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['medium', 'high'],
    }])
    client.close()
  })

  it('dispatches notifications and contains server-request handler failure', async () => {
    const { client, peer } = await initialized()
    const notifications: string[] = []
    const detach = client.onNotification(({ method }) => { notifications.push(method) })
    const disposeHandler = client.setRequestHandler(async (method, params) => ({ method, params }))
    peer.send(
      { method: 'turn/started', params: { threadId: 'thread-1' } },
      { id: 'approval', method: 'item/fileChange/requestApproval', params: { threadId: 'thread-1' } },
    )
    expect(await peer.nextResponse('approval')).toMatchObject({
      result: { method: 'item/fileChange/requestApproval', params: { threadId: 'thread-1' } },
    })
    expect(notifications).toEqual(['turn/started'])
    detach()
    disposeHandler()

    peer.send({ id: 'unknown', method: 'future/request', params: {} })
    expect(await peer.nextResponse('unknown')).toMatchObject({ error: { code: -32603 } })
    client.close()
  })

  it('contains duplicate registration and fails pending work on stream closure', async () => {
    const { client, peer, input } = await initialized()
    const handler = async (): Promise<unknown> => ({})
    client.setRequestHandler(handler)
    expect(() => client.setRequestHandler(handler)).toThrow('already registered')

    const pending = client.startThread({ cwd: 'C:\\work', ephemeral: false })
    await peer.nextMethod('thread/start')
    input.end()
    await expect(pending).rejects.toThrow(/(?:protocol stream|JSON-RPC input) closed/)
    client.close()
    client.close()
    expect(() => { client.start() }).toThrow('client is closed')
  })

  it('rejects empty turn text before sending a request', async () => {
    const { client } = await initialized()
    await expect(client.startTurn({ threadId: 'thread-1', texts: ['  '] }))
      .rejects.toThrow('nonblank text')
    client.close()
  })

  it('observes output stream errors as fatal protocol failures', async () => {
    const { client, output } = fixture()
    client.start()
    output.emit('error', new Error('stdin broke'))
    await expect(client.failure).rejects.toThrow('stdin broke')
    client.close()
  })
})

describe('CodexAppServerHost', () => {
  it('spawns and initializes one process for concurrent consumers', async () => {
    const child = fakeChild()
    const spawn = vi.fn(() => child.handle)
    const host = new CodexAppServerHost({ cwd: 'C:\\host', env: { MARKER: '1' }, spawn })
    const first = host.start()
    const second = host.start()
    expect(first).toBe(second)
    const initialize = await child.peer.nextMethod('initialize')
    child.peer.respond(initialize, { userAgent: 'codex-cli 0.147.0' })
    await child.peer.nextMethod('initialized')
    const clients = await Promise.all([first, second])
    expect(clients[0]).toBe(clients[1])
    expect(spawn).toHaveBeenCalledOnce()
    expect(spawn).toHaveBeenCalledWith({
      argv: codexAppServerArgv(),
      cwd: 'C:\\host',
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: DEFAULT_CODEX_APP_SERVER_DISPOSE_GRACE_MS,
      env: { MARKER: '1' },
    })
    const disposal = host.dispose()
    expect(host.dispose()).toBe(disposal)
    await disposal
    expect(child.terminate).toHaveBeenCalledOnce()
    expect(child.waitForExit).toHaveBeenCalledOnce()
  })

  it('does not finish disposal before the managed tree exits', async () => {
    const child = fakeChild(false)
    const host = new CodexAppServerHost({ cwd: 'C:\\host', spawn: () => child.handle })
    const starting = host.start()
    const initialize = await child.peer.nextMethod('initialize')
    child.peer.respond(initialize, {})
    await child.peer.nextMethod('initialized')
    await starting
    let disposed = false
    const disposal = host.dispose().then(() => { disposed = true })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(disposed).toBe(false)
    child.settle()
    await disposal
    expect(disposed).toBe(true)
  })

  it('rolls startup back and rejects future starts after disposal', async () => {
    const child = fakeChild()
    const host = new CodexAppServerHost({ cwd: 'C:\\host', spawn: () => child.handle })
    const starting = host.start()
    const initialize = await child.peer.nextMethod('initialize')
    child.peer.respond(initialize, null)
    await expect(starting).rejects.toThrow('invalid initialize response')
    expect(child.terminate).toHaveBeenCalledOnce()
    await host.dispose()
    await expect(host.start()).rejects.toThrow('host is closing')
  })

  it('surfaces unexpected process exit after publication', async () => {
    const child = fakeChild(false)
    const host = new CodexAppServerHost({ cwd: 'C:\\host', spawn: () => child.handle })
    const starting = host.start()
    const initialize = await child.peer.nextMethod('initialize')
    child.peer.respond(initialize, {})
    await child.peer.nextMethod('initialized')
    await starting
    child.settle({ exitCode: 9, signal: null })
    await expect(host.failure).rejects.toThrow('code 9')
    await host.dispose()
  })

  it('resolves the fixed Windows and POSIX command boundaries', () => {
    expect(codexAppServerArgv('win32')).toEqual([
      'cmd.exe', '/d', '/s', '/c', 'codex', 'app-server', '--stdio',
    ])
    expect(codexAppServerArgv('linux')).toEqual(['codex', 'app-server', '--stdio'])
  })
})
