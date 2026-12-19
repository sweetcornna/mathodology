import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionEventBody } from '@shared/types'
import type { SpawnedTurn, TurnRequest } from '../src/main/agents/base'
import { acpAdapter, onAcpModelsLearned } from '../src/main/agents/acp'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('../src/main/agents/base', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/agents/base')>(), spawnLines: spawnMock
}))

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }
type Exit = Awaited<SpawnedTurn['exited']>
const request: TurnRequest = {
  binary: 'mock-acp', cwd: '/test/project', prompt: 'Review the project', permissionMode: 'plan',
  settings: { binaryPath: '', defaultModel: '', extraArgs: '', env: '' }, env: {}
}
const modes = { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }, { id: 'default' }, { id: 'plan' }] }

function server(overrides: Partial<TurnRequest> = {}, agent = 'test-acp') {
  let receive!: (line: string) => void
  let resolveExit!: (exit: Exit) => void
  const sent: Frame[] = []
  const stdin = {
    destroyed: false, writable: true,
    write: vi.fn((line: string) => { sent.push(JSON.parse(line) as Frame); return true }),
    end: vi.fn()
  }
  const child = { stdin, exitCode: null as number | null, signalCode: null }
  const kill = vi.fn()
  const beginStop = vi.fn()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const after = (ms: number, action: () => void): (() => void) => {
    const timer = setTimeout(action, ms)
    timers.add(timer)
    return () => { clearTimeout(timer); timers.delete(timer) }
  }
  let stopping = false
  const stop = vi.fn(() => {
    if (stopping) return
    stopping = true
    after(1500, () => kill('SIGTERM'))
    after(3500, () => kill('SIGKILL'))
  })
  const finish = () => { stdin.end(); stop() }
  const exited = new Promise<Exit>((resolve) => { resolveExit = resolve })
  spawnMock.mockImplementation((_binary, _args, _cwd, _env, onLine: (line: string) => void): SpawnedTurn => {
    receive = onLine
    return { child: child as unknown as ChildProcessWithoutNullStreams, started: Promise.resolve(), exited, kill, beginStop, after, stop, finish }
  })
  const events: SessionEventBody[] = []
  const turn = acpAdapter({ id: agent, name: 'Test ACP', bins: ['test-acp'], acpArgs: [] })
    .start({ ...request, ...overrides }, { emit: (event) => events.push(event), nativeSession: vi.fn() })
  const respond = async (method: string, result: unknown, error?: unknown): Promise<void> => {
    const call = sent.findLast((frame) => frame.method === method)
    expect(call, `Missing client request ${method}`).toBeDefined()
    receive(JSON.stringify({ id: call!.id, ...(error ? { error } : { result }) }))
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    sent, turn, events, child, kill, beginStop, stdin, respond,
    deliver(frame: Frame) { receive(JSON.stringify(frame)) },
    async initialize() { await respond('initialize', { agentCapabilities: { loadSession: true } }) },
    async newSession(session: Record<string, unknown> = { modes }) {
      await respond(overrides.resumeId ? 'session/load' : 'session/new', { sessionId: 'test-session', ...session })
    },
    async exit() {
      child.exitCode = 0
      timers.forEach(clearTimeout)
      resolveExit({ code: 0, signal: null, stderr: '' })
      await turn.done
    }
  }
}

beforeEach(() => { spawnMock.mockReset(); vi.useFakeTimers() })
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

describe('ACP permission and cancellation lifecycle', () => {
  it('notifies listeners when an agent reports its models', async () => {
    const learned = vi.fn()
    const stop = onAcpModelsLearned(learned)
    const app = server({ permissionMode: 'bypass' }, 'model-report-acp')
    await app.initialize()
    await app.newSession({
      modes,
      configOptions: [{
        id: 'model',
        category: 'model',
        options: [{
          group: 'DeepSeek',
          name: 'DeepSeek',
          options: [{ value: 'deepseek-flash', name: 'DeepSeek Flash' }]
        }]
      }]
    })
    expect(learned).toHaveBeenCalledWith('model-report-acp')
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    await app.exit()
    stop()
  })

  it.each(['plan', 'ask'] as const)('does not send a prompt when switching to %s fails', async (permissionMode) => {
    const app = server({ permissionMode, resumeId: 'previous-session' })
    await app.initialize()
    await app.newSession()
    await app.respond('session/set_mode', undefined, { code: -32602, message: 'Mode switch rejected' })
    expect(app.sent.some((frame) => frame.method === 'session/prompt')).toBe(false)
    expect(app.events).toContainEqual(expect.objectContaining({ kind: 'notice', level: 'error', text: expect.stringContaining('Mode switch rejected') }))
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: false })
    await app.exit()
  })

  it.each([
    { permissionMode: 'plan', session: { modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }] } } },
    { permissionMode: 'ask', session: { modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo' }] } } },
    { permissionMode: 'plan', session: {} },
    { permissionMode: 'plan', resumeId: 'old', session: {} },
    { permissionMode: 'ask', resumeId: 'old', session: { modes: { currentModeId: 'yolo' } } }
  ] as const)('refuses an unverified restrictive mode: %j', async ({ permissionMode, session, ...rest }) => {
    const app = server({ permissionMode, ...rest })
    await app.initialize()
    await app.newSession(session)
    expect(app.sent.some((frame) => frame.method === 'session/prompt')).toBe(false)
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: false })
    await app.exit()
  })

  it.each(['plan', 'ask', 'acceptEdits'] as const)('sends the prompt only after establishing %s mode', async (permissionMode) => {
    const app = server({ permissionMode })
    await app.initialize()
    await app.newSession()
    expect(app.sent.at(-1)).toMatchObject({ method: 'session/set_mode', params: { modeId: permissionMode === 'plan' ? 'plan' : 'default' } })
    expect(app.sent.some((frame) => frame.method === 'session/prompt')).toBe(false)
    await app.respond('session/set_mode', {})
    expect(app.sent.at(-1)).toMatchObject({ method: 'session/prompt' })
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: true })
    await app.exit()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(app.kill).not.toHaveBeenCalled()
  })

  it.each(['ask', 'acceptEdits'] as const)('keeps fresh no-mode ACP agents usable with %s permission callbacks', async (permissionMode) => {
    const app = server({ permissionMode })
    await app.initialize()
    await app.newSession({})
    expect(app.sent.at(-1)).toMatchObject({ method: 'session/prompt' })
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    await app.exit()
  })

  it.each(['ask', 'acceptEdits'] as const)('resumes no-mode ACP agents with %s permission callbacks', async (permissionMode) => {
    const rule = 'Keep source files and papers free of generation signatures.'
    const app = server({ permissionMode, resumeId: 'existing-session', systemAppend: rule })
    await app.initialize()
    await app.newSession({})
    expect(app.sent.at(-1)).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 'existing-session', prompt: [{ type: 'text', text: rule + '\n\n---\n\n' + request.prompt }] }
    })
    expect(app.sent.some((frame) => frame.method === 'session/set_mode')).toBe(false)
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: true })
    await app.exit()
  })

  it.each(['initialize', 'session/new', 'session/set_mode'])('never sends a prompt after cancellation during %s', async (stage) => {
    const app = server()
    if (stage !== 'initialize') await app.initialize()
    if (stage === 'session/set_mode') await app.newSession()
    app.turn.interrupt()
    expect(app.beginStop).toHaveBeenCalledOnce()
    expect(app.kill).toHaveBeenCalledWith('SIGTERM')
    await app.respond(stage, { sessionId: 'test-session', modes })
    expect(app.sent.some((frame) => frame.method === 'session/prompt')).toBe(false)
    await app.exit()
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: false, summary: 'interrupted' })
  })

  it('cancels an active prompt and escalates even if its leader exits first', async () => {
    const app = server()
    await app.initialize()
    await app.newSession()
    await app.respond('session/set_mode', {})
    app.turn.interrupt()
    expect(app.sent.at(-1)).toMatchObject({ method: 'session/cancel' })
    expect(app.beginStop.mock.invocationCallOrder[0]).toBeLessThan(app.stdin.write.mock.invocationCallOrder.at(-1)!)
    app.child.exitCode = 0
    await vi.advanceTimersByTimeAsync(9_000)
    expect(app.kill).toHaveBeenCalledWith('SIGKILL')
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    expect(app.events.at(-1)).toMatchObject({ kind: 'turn.completed', ok: false, summary: 'interrupted' })
    await app.exit()
  })

  it('allows cancelling lingering processes after a successful prompt result', async () => {
    const app = server({ permissionMode: 'ask' })
    await app.initialize()
    await app.newSession({})
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    app.turn.interrupt()
    expect(app.beginStop).toHaveBeenCalledOnce()
    expect(app.kill).toHaveBeenCalledWith('SIGTERM')
    expect(app.sent.some((frame) => frame.method === 'session/cancel')).toBe(false)
    await app.exit()
    expect(app.events.filter((event) => event.kind === 'turn.completed')).toHaveLength(1)
  })
})

describe('ACP questions', () => {
  async function started(agent = 'test-acp') {
    const app = server({ permissionMode: 'bypass' }, agent)
    await app.initialize()
    await app.newSession({})
    return app
  }

  const form = {
    mode: 'form',
    sessionId: 'test-session',
    message: 'How should we build the model?',
    requestedSchema: {
      type: 'object',
      properties: {
        runtime: {
          type: 'string',
          title: 'Runtime',
          description: 'Pick the runtime for the solver.',
          oneOf: [{ title: 'Node.js', const: 'node' }, { title: 'Bun', const: 'bun' }],
          default: 'node'
        },
        goals: {
          type: 'array', title: 'Goals', minItems: 1, items: { enum: ['fast', 'small'] }
        },
        iterations: { type: 'integer', title: 'Iterations', minimum: 1 },
        reproducible: { type: 'boolean', title: 'Use a fixed seed?', default: false },
        comment: { type: 'string', title: 'Comment' }
      },
      required: ['runtime', 'iterations']
    }
  }

  it('advertises form support and round-trips typed OpenCode-style fields while in bypass mode', async () => {
    const app = await started('opencode')
    expect(app.sent[0]).toMatchObject({
      method: 'initialize', params: { clientCapabilities: { elicitation: { form: {} } } }
    })
    app.deliver({ id: 'form-1', method: 'elicitation/create', params: form })
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    expect(event).toMatchObject({
      title: form.message,
      questions: [
        { id: 'runtime', question: 'Runtime', details: 'Pick the runtime for the solver.', defaultAnswers: ['node'], required: true, options: [{ label: 'Node.js', value: 'node' }, { label: 'Bun', value: 'bun' }] },
        { id: 'goals', multiSelect: true, required: false },
        { id: 'iterations', question: 'Iterations', required: true },
        { id: 'reproducible', defaultAnswers: ['false'] },
        { id: 'comment', required: false }
      ]
    })
    expect(app.sent.some((frame) => frame.id === 'form-1')).toBe(false)
    app.turn.respondPermission(event.requestId, true, false, { runtime: ['Node.js'], iterations: ['0'] })
    expect(app.sent.some((frame) => frame.id === 'form-1')).toBe(false)
    app.turn.respondPermission(event.requestId, true, false, {
      runtime: ['bun'], goals: ['fast', 'small'], iterations: ['3'], reproducible: ['false'], extra: ['ignored']
    })
    expect(app.sent.at(-1)).toMatchObject({
      id: 'form-1', result: { action: 'accept', content: { runtime: 'bun', goals: ['fast', 'small'], iterations: 3, reproducible: false } }
    })
    expect((app.sent.at(-1)!.result as { content: Record<string, unknown> }).content).not.toHaveProperty('extra')
    expect(app.events.at(-1)).toMatchObject({ kind: 'permission.resolved', allow: true, requestId: event.requestId })
    await app.respond('session/prompt', { stopReason: 'end_turn' })
    await app.exit()
  })

  it('declines skipped forms and cancels pending forms when the agent withdraws them', async () => {
    const app = await started()
    app.deliver({ id: 'skip', method: 'elicitation/create', params: form })
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    app.turn.respondPermission(event.requestId, false)
    expect(app.sent.at(-1)).toMatchObject({ id: 'skip', result: { action: 'decline' } })
    app.deliver({ id: 'withdraw', method: 'elicitation/create', params: form })
    const withdrawn = app.events.findLast((item) => item.kind === 'permission.request')!
    app.deliver({ method: '$/cancel_request', params: { requestId: 'withdraw' } })
    expect(app.sent.at(-1)).toMatchObject({ id: 'withdraw', result: { action: 'cancel' } })
    expect(app.events.at(-1)).toMatchObject({ kind: 'permission.resolved', requestId: withdrawn.requestId, allow: false })
    app.turn.respondPermission(withdrawn.requestId, false)
    expect(app.sent.filter((frame) => frame.id === 'withdraw')).toHaveLength(1)
    await app.exit()
  })

  it('declines credentials in form mode and does not accept URL or unrelated session requests', async () => {
    const app = await started()
    app.deliver({
      id: 'credential', method: 'elicitation/create',
      params: { ...form, requestedSchema: { type: 'object', properties: { apiKey: { type: 'string', title: 'API key' } } } }
    })
    expect(app.sent.at(-1)).toMatchObject({ id: 'credential', result: { action: 'decline' } })
    app.deliver({ id: 'url', method: 'elicitation/create', params: { ...form, mode: 'url', url: 'https://example.com' } })
    expect(app.sent.at(-1)).toMatchObject({ id: 'url', error: { code: -32602 } })
    app.deliver({ id: 'wrong-session', method: 'elicitation/create', params: { ...form, sessionId: 'other-session' } })
    expect(app.sent.at(-1)).toMatchObject({ id: 'wrong-session', error: { code: -32602 } })
    expect(app.events.filter((item) => item.kind === 'permission.request')).toHaveLength(0)
    await app.exit()
  })

  it('answers all-optional forms with an empty content map when submitted', async () => {
    const app = await started()
    app.deliver({
      id: 'optional', method: 'elicitation/create',
      params: { ...form, requestedSchema: { type: 'object', properties: { comment: { type: 'string' } } } }
    })
    const question = app.events.findLast((item) => item.kind === 'permission.request')!
    app.turn.respondPermission(question.requestId, true, false, {})
    expect(app.sent.at(-1)).toMatchObject({ id: 'optional', result: { action: 'accept', content: {} } })
    await app.exit()
  })

  it('answers Qwen question metadata with indexed strings rather than allowing in bypass mode', async () => {
    const app = await started('qwen')
    app.deliver({
      id: 88, method: 'session/request_permission',
      params: {
        sessionId: 'test-session',
        options: [
          { optionId: 'proceed_once', name: 'Submit', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' }
        ],
        toolCall: {
          title: 'AskUserQuestion', toolCallId: 'question-tool', rawInput: {},
          _meta: {
            qwenInteractionKind: 'user_question',
            qwenQuestions: [
              { question: 'Which features?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
              { question: 'Private value?', isSecret: true }
            ]
          }
        }
      }
    })
    expect(app.sent.some((frame) => frame.id === 88)).toBe(false)
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    expect(event.questions).toMatchObject([{ id: '0', multiSelect: true }, { id: '1', secret: true }])
    app.turn.respondPermission(event.requestId, true, false, { '0': ['A', 'B'], '1': ['sample-private-value'] })
    expect(app.sent.at(-1)).toMatchObject({
      id: 88, result: { outcome: { outcome: 'selected', optionId: 'proceed_once' }, answers: { '0': 'A, B', '1': 'sample-private-value' } }
    })
    expect(app.events.at(-1)).toMatchObject({ kind: 'permission.resolved', answers: { '1': ['[redacted]'] } })
    app.deliver({
      method: 'session/update', params: {
        sessionId: 'test-session',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'question-tool', status: 'completed', rawOutput: 'sample-private-value' }
      }
    })
    expect(app.events.at(-1)).toMatchObject({ kind: 'tool.result', output: '[redacted]' })
    expect(JSON.stringify(app.events)).not.toContain('sample-private-value')
    await app.exit()
  })

  it('answers the Kimi legacy question with the selected option ID and preserves approval handling', async () => {
    const app = await started('kimi')
    app.deliver({
      id: 73, method: 'session/request_permission',
      params: {
        sessionId: 'test-session',
        toolCall: {
          title: 'AskUserQuestion', toolCallId: 'question-tool',
          content: [{ type: 'content', content: { type: 'text', text: 'Which color?' } }]
        },
        options: [
          { optionId: 'q0_opt_0', name: 'Red', kind: 'allow_once' },
          { optionId: 'q0_opt_1', name: 'Blue', kind: 'allow_once' },
          { optionId: 'q0_skip', name: 'Skip', kind: 'reject_once' }
        ]
      }
    })
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    expect(event.questions).toMatchObject([{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }])
    app.turn.respondPermission(event.requestId, true, false, { q0: ['q0_opt_1'] })
    expect(app.sent.at(-1)).toMatchObject({ id: 73, result: { outcome: { outcome: 'selected', optionId: 'q0_opt_1' } } })
    app.deliver({
      id: 74, method: 'session/request_permission',
      params: {
        sessionId: 'test-session',
        toolCall: { title: 'Run a command', kind: 'execute', toolCallId: 'approval-tool' },
        options: [{ optionId: 'allow', kind: 'allow_once' }]
      }
    })
    expect(app.sent.at(-1)).toMatchObject({ id: 74, result: { outcome: { outcome: 'selected', optionId: 'allow' } } })
    await app.exit()
  })

  it('maps legacy Hermes clarify choices to their original option IDs', async () => {
    const app = await started('hermes')
    app.deliver({
      id: 75, method: 'session/request_permission',
      params: {
        sessionId: 'test-session',
        toolCall: {
          title: 'Continue how?', toolCallId: 'clarify-prompt-1', kind: 'other',
          rawInput: { question: 'Continue how?', choices: ['Linear', 'Logistic'] }
        },
        options: [
          { optionId: 'choice-0', name: 'Linear', kind: 'allow_once' },
          { optionId: 'choice-1', name: 'Logistic', kind: 'allow_once' },
          { optionId: 'skip', name: 'Skip', kind: 'reject_once' }
        ]
      }
    })
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    expect(event.questions).toMatchObject([{ question: 'Continue how?', options: [{ label: 'Linear' }, { label: 'Logistic' }] }])
    app.turn.respondPermission(event.requestId, true, false, { q0: ['choice-1'] })
    expect(app.sent.at(-1)).toMatchObject({ id: 75, result: { outcome: { outcome: 'selected', optionId: 'choice-1' } } })
    await app.exit()
  })

  const cursorQuestion = {
    method: 'cursor/ask_question',
    params: {
      toolCallId: 'call-1', title: 'Model decisions',
      questions: [
        { id: 'model', prompt: 'Which model?', options: [{ id: 'linear', label: 'Linear model' }] },
        { id: 'checks', prompt: 'Which checks?', allowMultiple: true, options: [{ id: 'accuracy', label: 'Accuracy' }, { id: 'speed', label: 'Speed' }] }
      ]
    }
  }

  it('returns Cursor option IDs using its native answer envelope, and sends distinct skip and cancel outcomes', async () => {
    const app = await started('cursor')
    app.deliver({ id: 'cursor-answer', ...cursorQuestion })
    const event = app.events.findLast((item) => item.kind === 'permission.request')!
    expect(event).toMatchObject({
      toolName: 'cursor/ask_question', title: 'Model decisions', callId: 'call-1',
      questions: [
        { id: 'model', question: 'Which model?', options: [{ value: 'linear', label: 'Linear model' }], allowOther: false },
        { id: 'checks', multiSelect: true }
      ]
    })
    app.turn.respondPermission(event.requestId, true, false, { model: ['Linear model'], checks: ['speed'] })
    expect(app.sent.some((frame) => frame.id === 'cursor-answer')).toBe(false)
    app.turn.respondPermission(event.requestId, true, false, { model: ['linear'], checks: ['accuracy', 'speed'] })
    expect(app.sent.at(-1)).toMatchObject({
      id: 'cursor-answer',
      result: {
        outcome: {
          outcome: 'answered',
          answers: [
            { questionId: 'model', selectedOptionIds: ['linear'] },
            { questionId: 'checks', selectedOptionIds: ['accuracy', 'speed'] }
          ]
        }
      }
    })
    app.deliver({ id: 'cursor-skip', ...cursorQuestion })
    const skipped = app.events.findLast((item) => item.kind === 'permission.request')!
    app.turn.respondPermission(skipped.requestId, false)
    expect(app.sent.at(-1)).toMatchObject({ id: 'cursor-skip', result: { outcome: { outcome: 'skipped' } } })
    app.deliver({ id: 'cursor-cancel', ...cursorQuestion })
    app.turn.interrupt()
    expect(app.sent.find((frame) => frame.id === 'cursor-cancel')).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
    await app.exit()
  })

  it('does not accept Cursor extension calls from unrelated ACP agents', async () => {
    const app = await started('test-acp')
    app.deliver({ id: 'not-cursor', ...cursorQuestion })
    expect(app.sent.at(-1)).toMatchObject({ id: 'not-cursor', error: { code: -32601 } })
    expect(app.events.some((item) => item.kind === 'permission.request')).toBe(false)
    await app.exit()
  })
})
