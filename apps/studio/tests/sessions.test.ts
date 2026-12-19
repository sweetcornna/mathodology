import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Settings } from '@shared/types'
import type { AgentAdapter, TurnRequest, TurnSink } from '../src/main/agents/base'
import { textQuestion } from '../src/main/agents/text-question'
import { ArtifactStore } from '../src/main/artifacts'
import { CONTEST_ARTIFACT_RULE } from '../src/main/kit'
import { ADAPTERS, SessionManager } from '../src/main/sessions'
import { Store } from '../src/main/store'

// No login shell and no installed CLI: the agent is the fake below.
const detection = vi.hoisted(() => ({ agentEnv: vi.fn<() => Promise<NodeJS.ProcessEnv>>() }))
vi.mock('../src/main/agents/detect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/agents/detect')>()),
  agentEnv: detection.agentEnv,
  resolveBinary: () => '/usr/bin/true'
}))
beforeEach(() => detection.agentEnv.mockReset().mockResolvedValue({}))

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), 'studio-sess-'))
  dirs.push(d)
  return d
}

/** A turn that runs until the test finishes it, as an interrupted CLI winding down would. */
function fakeAgent(): { requests: TurnRequest[]; finish(): Promise<void> } {
  const turns: { sink: TurnSink; end(): void }[] = []
  const requests: TurnRequest[] = []
  const adapter: AgentAdapter = {
    ...ADAPTERS.claude,
    start(req, sink) {
      requests.push(req)
      let end = (): void => undefined
      const done = new Promise<void>((r) => (end = r))
      turns.push({ sink, end })
      return { interrupt() {}, respondPermission() {}, done }
    }
  }
  ADAPTERS.claude = adapter
  return {
    requests,
    async finish() {
      for (const t of turns.splice(0)) {
        t.sink.emit({ kind: 'assistant.text', blockId: 'b', text: 'late reply' })
        t.sink.emit({ kind: 'turn.completed', ok: false, summary: 'interrupted', usage: { inputTokens: 5 } })
        t.end()
      }
      await new Promise((r) => setTimeout(r, 20))
    }
  }
}

function setup() {
  const data = temp()
  // One level down, so a name that escapes the project still lands in a folder the test removes.
  const path = join(temp(), 'project')
  mkdirSync(path)
  const project: Project = { id: 'p1', name: 'P', path, contest: 'MCM', createdAt: 0, kitInstalled: true }
  const store = new Store(data)
  store.upsertProject(project)
  const changed: string[] = []
  const manager = new SessionManager(store, new ArtifactStore(join(data, 'artifacts')), () => ({ agents: { claude: { binaryPath: '', defaultModel: '', extraArgs: '', env: '' } }, connectors: [] }) as unknown as Settings, {
    event: () => undefined,
    changed: (s) => changed.push(s.id),
    filesChanged: () => undefined,
    artifactsChanged: () => undefined
  })
  const session = manager.create({ projectId: 'p1', agent: 'claude', permissionMode: 'ask' })
  return { data, project, store, manager, session, changed }
}

it('sends the attribution rule in new and resumed Studio turns', async () => {
  const { manager, project, store } = setup()
  const session = manager.create({ projectId: project.id, agent: 'codex', permissionMode: 'ask' })
  const start = vi.spyOn(ADAPTERS.codex, 'start').mockImplementation((_req, sink) => {
    sink.nativeSession('fixture-thread')
    sink.emit({ kind: 'turn.completed', ok: true })
    return { interrupt() {}, respondPermission() {}, done: Promise.resolve() }
  })
  try {
    await manager.send({ sessionId: session.id, text: 'Start a draft', attachments: [] })
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
    expect(start.mock.calls[0][0].systemAppend).toContain(CONTEST_ARTIFACT_RULE)
    await manager.send({ sessionId: session.id, text: 'Continue the draft', attachments: [] })
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
    expect(start.mock.calls[1][0]).toMatchObject({ resumeId: 'fixture-thread', systemAppend: CONTEST_ARTIFACT_RULE })
    expect(store.events(session.id).filter((event) => event.kind === 'user.message').map((event) => event.text))
      .toEqual(['Start a draft', 'Continue the draft'])
  } finally {
    start.mockRestore()
    store.flush()
  }
})

describe('agent questions in a session', () => {
  function questionAgent() {
    const prompts: string[] = []
    const turns: { sink: TurnSink; end(): void; respond: ReturnType<typeof vi.fn> }[] = []
    ADAPTERS.claude = {
      ...ADAPTERS.claude,
      start(req, sink) {
        prompts.push(req.prompt)
        let end!: () => void
        const done = new Promise<void>((resolve) => { end = resolve })
        const respond = vi.fn()
        turns.push({ sink, end, respond })
        return { done, interrupt() {}, respondPermission: respond }
      }
    }
    return { prompts, turns }
  }

  it.each([
    ['I can prepare either format.\n\n**Which contest should I use?**', 'Which contest should I use?'],
    ['我可以用两种格式。你更希望用哪种？', '你更希望用哪种？'],
    ['> Would you prefer MCM?', undefined],
    ['```md\nWhich contest should I use?\n```', undefined],
    ['Which contest should I use?\n\nHere is a worked example.', undefined],
    ['What is a Pareto optimum?', undefined]
  ])('detects a direct final follow-up in %j', (text, expected) => {
    expect(textQuestion(text)).toBe(expected)
  })

  it('replies to a completed plain-text question as a new turn in the same session', async () => {
    const { prompts, turns } = questionAgent()
    const { store, manager, session } = setup()
    await manager.send({ sessionId: session.id, text: 'Help with my paper', attachments: [] })
    const question = 'Which contest should I use?'
    turns[0].sink.emit({ kind: 'assistant.text', blockId: 'q', text: question })
    expect(store.events(session.id).some((e) => e.kind === 'permission.request')).toBe(false)
    turns[0].sink.emit({ kind: 'turn.completed', ok: true })
    turns[0].end()
    await vi.waitFor(() => expect(store.events(session.id).at(-1)).toMatchObject({
      kind: 'permission.request', questionTransport: 'message', questions: [{ id: 'reply', question }]
    }))
    const request = store.events(session.id).at(-1)
    if (request?.kind !== 'permission.request') throw new Error('Missing question')
    expect(store.session(session.id)?.status).toBe('idle')
    await manager.respondPermission(session.id, request.requestId, true, false, { reply: ['MCM'] })
    await manager.respondPermission(session.id, request.requestId, true, false, { reply: ['Duplicate'] })
    expect(prompts).toEqual(['Help with my paper', 'MCM'])
    expect(turns[0].respond).not.toHaveBeenCalled()
    expect(store.events(session.id)).toContainEqual(expect.objectContaining({ kind: 'user.message', text: 'MCM' }))
    turns[1].sink.emit({ kind: 'turn.completed', ok: true })
    turns[1].end()
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
    store.flush()
  })

  it('keeps a native request in its turn and does not recreate its text as a follow-up', async () => {
    const { prompts, turns } = questionAgent()
    const { store, manager, session } = setup()
    await manager.send({ sessionId: session.id, text: 'Help with my paper', attachments: [] })
    const question = 'Which contest should I use?'
    const turn = turns[0]
    turn.sink.emit({ kind: 'permission.request', requestId: 'native', toolName: 'question', title: question, input: null,
      questions: [{ id: 'contest', question, options: [{ label: 'MCM' }] }] })
    expect(store.session(session.id)?.status).toBe('waiting')
    await manager.respondPermission(session.id, 'native', true, undefined, { contest: ['MCM'] })
    expect(turn.respond).toHaveBeenCalledWith('native', true, undefined, { contest: ['MCM'] })
    turn.sink.emit({ kind: 'permission.resolved', requestId: 'native', allow: true })
    turn.sink.emit({ kind: 'assistant.text', blockId: 'q', text: question })
    turn.sink.emit({ kind: 'turn.completed', ok: true })
    turn.end()
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
    expect(prompts).toHaveLength(1)
    expect(store.events(session.id).filter((e) => e.kind === 'permission.request')).toHaveLength(1)
    store.flush()
  })
})

describe('deleting while a turn winds down', () => {
  it('does not bring a deleted session back', async () => {
    const agent = fakeAgent()
    const { data, store, manager, session, changed } = setup()
    await manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    manager.interrupt(session.id)
    store.removeSession(session.id)
    changed.length = 0
    await agent.finish()
    expect(store.session(session.id)).toBeUndefined()
    expect(changed).toEqual([])
    expect(existsSync(join(data, 'events', `${session.id}.jsonl`))).toBe(false)
    store.flush()
    expect(readFileSync(join(data, 'state.json'), 'utf8')).not.toContain(session.id)
  })

  it('leaves no orphan sessions when the project is removed', async () => {
    const agent = fakeAgent()
    const { data, store, manager, session } = setup()
    await manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    store.removeProject('p1')
    await agent.finish()
    expect(store.sessions).toEqual([])
    expect(existsSync(join(data, 'events', `${session.id}.jsonl`))).toBe(false)
    expect(() => manager.create({ projectId: 'p1', agent: 'claude', permissionMode: 'ask' })).toThrow('Unknown project')
    store.flush()
  })

  it('does not start a turn for a session deleted before the agent starts', async () => {
    const agent = fakeAgent()
    const { store, manager, session } = setup()
    const sending = manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    store.removeSession(session.id)
    await sending
    expect(agent.requests).toEqual([])
    expect(manager.isRunning(session.id)).toBe(false)
    store.flush()
  })
})

describe('reserving a turn before asynchronous preparation', () => {
  function delayedEnvironment(): () => void {
    let resolve!: (env: NodeJS.ProcessEnv) => void
    detection.agentEnv.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    return () => resolve({})
  }

  function controlledAgent() {
    const requests: TurnRequest[] = []
    const turns: { sink: TurnSink; end(): void }[] = []
    ADAPTERS.claude = {
      ...ADAPTERS.claude,
      start(req, sink) {
        requests.push(req)
        let end!: () => void
        const done = new Promise<void>((resolve) => { end = resolve })
        turns.push({ sink, end })
        return { done, interrupt() {}, respondPermission() {} }
      }
    }
    return { requests, turns }
  }

  it('queues simultaneous sends and keeps the next turn owned when old callbacks arrive', async () => {
    const release = delayedEnvironment()
    const agent = controlledAgent()
    const { store, manager, session } = setup()
    const first = manager.send({ sessionId: session.id, text: 'first', attachments: [] })
    await manager.send({ sessionId: session.id, text: 'second', attachments: [] })
    expect(manager.isRunning(session.id)).toBe(true)
    expect(store.session(session.id)?.status).toBe('running')
    expect(store.session(session.id)?.queue?.map((q) => q.text)).toEqual(['second'])
    expect(agent.requests).toHaveLength(0)
    release()
    await first
    expect(agent.requests.map((r) => r.prompt)).toEqual(['first'])
    agent.turns[0].sink.emit({ kind: 'turn.completed', ok: true })
    agent.turns[0].end()
    await new Promise((r) => setTimeout(r, 0))
    expect(agent.requests.map((r) => r.prompt)).toEqual(['first', 'second'])
    agent.turns[0].sink.emit({ kind: 'turn.completed', ok: false })
    expect(manager.isRunning(session.id)).toBe(true)
    expect(store.session(session.id)?.status).toBe('running')
    expect(store.events(session.id).filter((e) => e.kind === 'turn.completed')).toHaveLength(1)
    agent.turns[1].sink.emit({ kind: 'turn.completed', ok: true })
    agent.turns[1].end()
    await Promise.resolve()
    expect(manager.isRunning(session.id)).toBe(false)
    store.flush()
  })

  it('stops pending preparation immediately and cannot remove a newer turn when it resumes', async () => {
    const release = delayedEnvironment()
    const agent = controlledAgent()
    const { store, manager, session } = setup()
    const first = manager.send({ sessionId: session.id, text: 'cancelled', attachments: [] })
    manager.interrupt(session.id)
    expect(manager.isRunning(session.id)).toBe(false)
    expect(store.events(session.id).at(-1)).toMatchObject({ kind: 'turn.completed', ok: false, summary: 'interrupted' })
    await manager.send({ sessionId: session.id, text: 'replacement', attachments: [] })
    release()
    await first
    expect(agent.requests.map((r) => r.prompt)).toEqual(['replacement'])
    expect(manager.isRunning(session.id)).toBe(true)
    expect(store.session(session.id)?.status).toBe('running')
    agent.turns[0].sink.emit({ kind: 'turn.completed', ok: true })
    agent.turns[0].end()
    await Promise.resolve()
    store.flush()
  })

  it('shuts down a pending start without launching later or accepting more messages', async () => {
    const release = delayedEnvironment()
    const agent = fakeAgent()
    const { store, manager, session } = setup()
    const sending = manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    await manager.shutdown()
    release()
    await sending
    expect(agent.requests).toEqual([])
    expect(manager.isRunning(session.id)).toBe(false)
    expect(store.session(session.id)?.status).toBe('idle')
    await expect(manager.send({ sessionId: session.id, text: 'late', attachments: [] })).rejects.toThrow('shutting down')
    store.flush()
  })

  it('releases a reservation when environment preparation fails', async () => {
    detection.agentEnv.mockRejectedValueOnce(new Error('environment unavailable'))
    const agent = fakeAgent()
    const { store, manager, session } = setup()
    await expect(manager.send({ sessionId: session.id, text: 'first', attachments: [] })).rejects.toThrow('environment unavailable')
    expect(manager.isRunning(session.id)).toBe(false)
    expect(store.session(session.id)?.status).toBe('error')
    expect(store.events(session.id).at(-1)).toMatchObject({ kind: 'turn.completed', ok: false })
    await manager.send({ sessionId: session.id, text: 'retry', attachments: [] })
    expect(agent.requests.map((r) => r.prompt)).toEqual(['retry'])
    await agent.finish()
    store.flush()
  })

  it.each(['stop', 'delete'] as const)('ignores a preparation error arriving after %s', async (action) => {
    let reject!: (err: Error) => void
    detection.agentEnv.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const agent = fakeAgent()
    const { store, manager, session, data } = setup()
    const sending = manager.send({ sessionId: session.id, text: 'first', attachments: [] })
    manager.interrupt(session.id)
    if (action === 'delete') store.removeSession(session.id)
    reject(new Error('late environment failure'))
    await expect(sending).resolves.toBeUndefined()
    expect(agent.requests).toEqual([])
    expect(manager.isRunning(session.id)).toBe(false)
    if (action === 'delete') {
      expect(store.session(session.id)).toBeUndefined()
      expect(existsSync(join(data, 'events', `${session.id}.jsonl`))).toBe(false)
    } else {
      expect(store.session(session.id)?.status).toBe('idle')
      expect(store.events(session.id).filter((e) => e.kind === 'notice')).toEqual([])
    }
    store.flush()
  })
})

describe('attachments', () => {
  it('copies into the attachments folder whatever the name says', async () => {
    const agent = fakeAgent()
    const { project, store, manager, session } = setup()
    const source = join(temp(), 'data.csv')
    writeFileSync(source, 'a,b\n')
    await manager.send({ sessionId: session.id, text: 'look', attachments: [{ name: '../../escaped.csv', path: source }, { name: '..', path: source }] })
    expect(existsSync(join(project.path, '..', 'escaped.csv'))).toBe(false)
    expect(readFileSync(join(project.path, 'attachments/escaped.csv'), 'utf8')).toBe('a,b\n')
    expect(existsSync(join(project.path, 'attachments/attachment'))).toBe(true)
    expect(agent.requests[0].prompt).toContain('attachments/escaped.csv, attachments/attachment')
    await agent.finish()
    store.flush()
  })
})

describe('a CLI that cannot be started', () => {
  it('ends the turn with an error instead of leaving the session running', async () => {
    ADAPTERS.claude = {
      ...ADAPTERS.claude,
      start() {
        // What spawn throws on Windows for a command line over 32,767 characters.
        throw new Error('spawn ENAMETOOLONG')
      }
    }
    const { store, manager, session } = setup()
    await manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    expect(store.session(session.id)?.status).toBe('error')
    const events = store.events(session.id)
    expect(events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error', text: expect.stringContaining('spawn ENAMETOOLONG') })
    expect(events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: false })
    expect(manager.isRunning(session.id)).toBe(false)
    store.flush()
  })
})

describe('switching agents mid-turn', () => {
  it('does not give the new agent the old turn’s conversation id', async () => {
    const sinks: TurnSink[] = []
    let end = (): void => undefined
    ADAPTERS.claude = {
      ...ADAPTERS.claude,
      start(_req, sink) {
        sinks.push(sink)
        return { interrupt() {}, respondPermission() {}, done: new Promise<void>((r) => (end = r)) }
      }
    }
    const { store, manager, session } = setup()
    await manager.send({ sessionId: session.id, text: 'hi', attachments: [] })
    manager.update(session.id, { agent: 'codex' })
    sinks[0].nativeSession('claude-conversation')
    sinks[0].emit({ kind: 'turn.completed', ok: true })
    end()
    await new Promise((r) => setTimeout(r, 20))
    expect(store.session(session.id)).toMatchObject({ agent: 'codex', nativeSessionId: undefined })
    store.flush()
  })

  it('offers a fresh session id only to CLIs that take one', () => {
    expect(ADAPTERS.qoder.takesSessionId).toBe(true)
    expect(ADAPTERS.pi.takesSessionId).toBe(true)
    expect(ADAPTERS.codex.takesSessionId).toBeFalsy()
    expect(ADAPTERS.omp.takesSessionId).toBe(false)
    expect(ADAPTERS.opencode.takesSessionId).toBeFalsy()
  })
})

describe('sending queued messages', () => {
  it('keeps a queued item when auto-dispatch fails, then starts it in its owning session', async () => {
    const sinks: TurnSink[] = []
    const ends: (() => void)[] = []
    const requests: TurnRequest[] = []
    ADAPTERS.claude = {
      ...ADAPTERS.claude,
      start(req, sink) {
        requests.push(req)
        sinks.push(sink)
        return { interrupt() {}, respondPermission() {}, done: new Promise<void>((r) => ends.push(r)) }
      }
    }
    const { store, manager, session } = setup()
    const source = join(temp(), 'late.csv')
    await manager.send({ sessionId: session.id, text: 'first', attachments: [] })
    await manager.send({ sessionId: session.id, text: 'queued', attachments: [{ name: 'late.csv', path: source }] })
    const item = store.session(session.id)!.queue![0]
    const other = manager.create({ projectId: session.projectId, agent: 'claude', permissionMode: 'ask' })
    await expect(manager.sendQueued(other.id, item.id)).rejects.toThrow('Unknown queued message')
    await expect(manager.sendQueued(session.id, item.id)).rejects.toThrow('current turn')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      sinks[0].emit({ kind: 'turn.completed', ok: true })
      ends[0]()
      await vi.waitFor(() => expect(store.session(session.id)?.status).toBe('error'))
      expect(store.session(session.id)?.queue).toEqual([item])
      expect(requests).toHaveLength(1)
      writeFileSync(source, 'a,b')
      await manager.sendQueued(session.id, item.id)
      expect(store.session(session.id)?.queue).toEqual([])
      expect(requests[1].prompt).toContain('attachments/late.csv')
      sinks[1].emit({ kind: 'turn.completed', ok: true })
      ends[1]()
      await Promise.resolve()
    } finally {
      warn.mockRestore()
      store.flush()
    }
  })

  it('snapshots agent, model, effort, permission mode, environment and cwd before preparation', async () => {
    let resolve!: (env: NodeJS.ProcessEnv) => void
    detection.agentEnv.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const agent = fakeAgent()
    const { store, manager, session, project } = setup()
    manager.update(session.id, { model: 'model-before', effort: 'high', permissionMode: 'plan' })
    const sending = manager.send({ sessionId: session.id, text: 'start', attachments: [] })
    manager.update(session.id, { agent: 'codex', model: 'model-after', effort: 'low', permissionMode: 'bypass' })
    resolve({ STUDIO_TEST_ENV: 'before' })
    await sending
    expect(agent.requests).toMatchObject([{
      cwd: project.path, model: 'model-before', effort: 'high', permissionMode: 'plan', env: { STUDIO_TEST_ENV: 'before' }
    }])
    expect(store.session(session.id)?.agent).toBe('codex')
    await agent.finish()
    store.flush()
  })
})

it('keeps queued input and rolls back staged attachments when process admission fails', async () => {
  const agent = fakeAgent()
  const { store, manager, session, project } = setup()
  const source = join(temp(), 'queued.csv')
  writeFileSync(source, 'a,b')
  await manager.send({ sessionId: session.id, text: 'first', attachments: [] })
  await manager.send({ sessionId: session.id, text: 'queued', attachments: [{ name: 'queued.csv', path: source }] })
  await agent.finish()
  const [item] = store.session(session.id)!.queue!
  ADAPTERS.claude = {
    ...ADAPTERS.claude,
    start() {
      return { admitted: Promise.reject(new Error('spawn ENOENT')), interrupt() {}, respondPermission() {}, done: Promise.resolve() }
    }
  }
  await expect(manager.sendQueued(session.id, item.id)).rejects.toThrow('spawn ENOENT')
  expect(store.session(session.id)?.queue).toEqual([item])
  expect(store.events(session.id).filter((event) => event.kind === 'user.message')).toMatchObject([{ text: 'first' }])
  expect(existsSync(join(project.path, 'attachments/queued.csv'))).toBe(false)
  expect(manager.isRunning(session.id)).toBe(false)
  store.flush()
})

it('leaves versions captured by overlapping project turns unattributed', async () => {
  const turns: { sink: TurnSink; end(): void }[] = []
  ADAPTERS.claude = {
    ...ADAPTERS.claude,
    start(_req, sink) {
      let end!: () => void
      const done = new Promise<void>((resolve) => { end = resolve })
      turns.push({ sink, end })
      return { done, interrupt() {}, respondPermission() {} }
    }
  }
  const { data, project, store, manager, session } = setup()
  const other = manager.create({ projectId: project.id, agent: 'claude', permissionMode: 'ask' })
  await manager.send({ sessionId: session.id, text: 'first', attachments: [] })
  await manager.send({ sessionId: other.id, text: 'second', attachments: [] })
  writeFileSync(join(project.path, 'report.md'), 'written during concurrent turns')
  for (const turn of turns) {
    turn.sink.emit({ kind: 'turn.completed', ok: true })
    turn.end()
  }
  await Promise.resolve()
  const [artifact] = new ArtifactStore(join(data, 'artifacts')).list(project.id)
  expect(artifact.versions[0]).toMatchObject({ origin: 'external' })
  expect(artifact.versions[0].sessionId).toBeUndefined()
  expect(store.events(session.id).some((event) => event.kind === 'artifact.version')).toBe(false)
  store.flush()
})

it('attributes capitalized Path tool calls per-tool and deduplicates cumulative usage on resumed turns', async () => {
  const turns: { sink: TurnSink; end(): void }[] = []
  ADAPTERS.claude = {
    ...ADAPTERS.claude,
    cumulativeUsage: true,
    start(_req, sink) {
      let end!: () => void
      const done = new Promise<void>((resolve) => { end = resolve })
      turns.push({ sink, end })
      return { done, interrupt() {}, respondPermission() {} }
    }
  }
  const { data, project, store, manager, session } = setup()
  await manager.send({ sessionId: session.id, text: 'turn 1', attachments: [] })
  const outPath = join(project.path, 'model.py')
  turns[0].sink.nativeSession('conv-1')
  turns[0].sink.emit({ kind: 'tool.call', callId: 'w1', name: 'write_file', toolKind: 'write', title: 'model.py', input: { Path: outPath } })
  writeFileSync(outPath, 'print(1)\n')
  turns[0].sink.emit({ kind: 'tool.result', callId: 'w1', output: 'Created file.', isError: false })
  turns[0].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10 } })
  turns[0].end()
  await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))

  const [artifact] = new ArtifactStore(join(data, 'artifacts')).list(project.id)
  expect(artifact.rel).toBe('model.py')
  expect(artifact.versions[0]).toMatchObject({ origin: 'tool', tool: 'write_file', callId: 'w1', sessionId: session.id })
  expect(store.session(session.id)?.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, costUsd: 0 })

  // Second resumed turn reports cumulative totals (150, 35, 40) rather than incremental deltas.
  await manager.send({ sessionId: session.id, text: 'turn 2', attachments: [] })
  turns[1].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 150, outputTokens: 35, cacheReadTokens: 40 } })
  turns[1].end()
  await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
  expect(store.session(session.id)?.usage).toEqual({ inputTokens: 150, outputTokens: 35, cacheReadTokens: 40, costUsd: 0 })
  store.flush()
})

it('reconstructs cumulative usage baseline per native conversation after agent switch and restart', async () => {
  const turns: { sink: TurnSink; end(): void }[] = []
  ADAPTERS.claude = {
    ...ADAPTERS.claude,
    cumulativeUsage: false,
    start(_req, sink) {
      let end!: () => void
      const done = new Promise<void>((resolve) => { end = resolve })
      turns.push({ sink, end })
      return { done, interrupt() {}, respondPermission() {} }
    }
  }
  const origAgy = ADAPTERS.agy
  ADAPTERS.agy = {
    ...ADAPTERS.agy,
    cumulativeUsage: true,
    start(_req, sink) {
      let end!: () => void
      const done = new Promise<void>((resolve) => { end = resolve })
      turns.push({ sink, end })
      return { done, interrupt() {}, respondPermission() {} }
    }
  }
  try {
    const { data, store, manager, session } = setup()
    // Turn 1 on claude: 1000 input tokens
    await manager.send({ sessionId: session.id, text: 'turn 1', attachments: [] })
    turns[0].sink.emit({ kind: 'session.started', agent: 'claude', nativeSessionId: 'c-1', cwd: '' })
    turns[0].sink.nativeSession('c-1')
    turns[0].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0 } })
    turns[0].end()
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))

    // Switch session to agy, Turn 2: 100 input tokens (total session usage becomes 1100)
    manager.update(session.id, { agent: 'agy' })
    await manager.send({ sessionId: session.id, text: 'turn 2', attachments: [] })
    turns[1].sink.emit({ kind: 'session.started', agent: 'agy', nativeSessionId: 'a-1', cwd: '' })
    turns[1].sink.nativeSession('a-1')
    turns[1].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } })
    turns[1].end()
    await vi.waitFor(() => expect(manager.isRunning(session.id)).toBe(false))
    expect(store.session(session.id)?.usage.inputTokens).toBe(1100)
    store.flush()

    // Simulate Studio restart: fresh Store + fresh SessionManager (empty in-memory cumulativeUsage map)
    const reopenedStore = new Store(data)
    const reopenedSettings = { agents: { agy: { binaryPath: '', defaultModel: '', extraArgs: '', env: '' } }, connectors: [] } as unknown as Settings
    const reopenedManager = new SessionManager(reopenedStore, new ArtifactStore(join(data, 'artifacts')), () => reopenedSettings, {
      event: () => undefined,
      changed: () => undefined,
      filesChanged: () => undefined,
      artifactsChanged: () => undefined
    })
    await reopenedManager.send({ sessionId: session.id, text: 'turn 3', attachments: [] })
    turns[2].sink.emit({ kind: 'session.started', agent: 'agy', nativeSessionId: 'a-1', cwd: '' })
    turns[2].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 150, outputTokens: 25, cacheReadTokens: 0 } })
    turns[2].end()
    await vi.waitFor(() => expect(reopenedManager.isRunning(session.id)).toBe(false))
    expect(reopenedStore.session(session.id)?.usage).toEqual({ inputTokens: 1150, outputTokens: 75, cacheReadTokens: 0, costUsd: 0 })
    const lastCompleted = reopenedStore.events(session.id).findLast((e) => e.kind === 'turn.completed')
    expect(lastCompleted).toMatchObject({ kind: 'turn.completed', usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0 } })
    reopenedStore.flush()
  } finally {
    ADAPTERS.agy = origAgy
  }
})

it('reconstructs baseline from legacy raw cumulative usage events without summing them', async () => {
  const turns: { sink: TurnSink; end(): void }[] = []
  const origAgy = ADAPTERS.agy
  ADAPTERS.agy = {
    ...ADAPTERS.agy,
    cumulativeUsage: true,
    start(_req, sink) {
      let end!: () => void
      const done = new Promise<void>((resolve) => { end = resolve })
      turns.push({ sink, end })
      return { done, interrupt() {}, respondPermission() {} }
    }
  }
  try {
    const { data, store, session } = setup()
    store.upsertSession({
      ...session,
      agent: 'agy',
      nativeSessionId: 'a-1',
      usage: { inputTokens: 150, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 }
    })
    store.record(session.id, { kind: 'session.started', agent: 'agy', nativeSessionId: 'a-1', cwd: '' })
    store.record(session.id, { kind: 'turn.completed', ok: true, usage: { inputTokens: 100 } })
    store.record(session.id, { kind: 'session.started', agent: 'agy', nativeSessionId: 'a-1', cwd: '' })
    store.record(session.id, { kind: 'turn.completed', ok: true, usage: { inputTokens: 150 } })
    store.flush()

    const reopenedStore = new Store(data)
    const reopenedSettings = { agents: { agy: { binaryPath: '', defaultModel: '', extraArgs: '', env: '' } }, connectors: [] } as unknown as Settings
    const reopenedManager = new SessionManager(reopenedStore, new ArtifactStore(join(data, 'artifacts')), () => reopenedSettings, {
      event: () => undefined,
      changed: () => undefined,
      filesChanged: () => undefined,
      artifactsChanged: () => undefined
    })
    await reopenedManager.send({ sessionId: session.id, text: 'turn 3', attachments: [] })
    turns[0].sink.emit({ kind: 'session.started', agent: 'agy', nativeSessionId: 'a-1', cwd: '' })
    turns[0].sink.emit({ kind: 'turn.completed', ok: true, usage: { inputTokens: 200 } })
    turns[0].end()
    await vi.waitFor(() => expect(reopenedManager.isRunning(session.id)).toBe(false))

    expect(reopenedStore.session(session.id)?.usage.inputTokens).toBe(200)
    const lastCompleted = reopenedStore.events(session.id).findLast((e) => e.kind === 'turn.completed')
    expect(lastCompleted).toMatchObject({ kind: 'turn.completed', usage: { inputTokens: 50 } })
  } finally {
    ADAPTERS.agy = origAgy
  }
})
