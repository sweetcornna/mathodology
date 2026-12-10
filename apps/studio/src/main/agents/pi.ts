import { REDACTED_ANSWER, type AgentQuestion, type ModelInfo, type PermissionMode, type TodoItem } from '@shared/types'
import {
  askCli,
  classifyTool,
  cleanAnswers,
  parseJson,
  spawnLines,
  splitArgs,
  stderrTail,
  toolTitle,
  type AgentAdapter,
  type AgentInspection,
  type Turn,
  type TurnRequest,
  type TurnSink
} from './base'
import { parsePiForm, type PiForm } from './pi-form'

type Json = Record<string, unknown>

const PROMPT_ID = 'studio-prompt'
const STATE_ID = 'studio-state'

interface PendingDialog {
  method: string
  options: string[]
  questions?: AgentQuestion[]
  form?: PiForm
  deadline?: ReturnType<typeof setTimeout>
}

const APPROVE = /^(approve|allow|yes|accept)\b/i
const DENY = /^(deny|block|reject|decline|no)\b/i
const CONFIRM_OPTIONS = ['Yes', 'No']

function askQuestions(value: unknown): AgentQuestion[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  const questions: AgentQuestion[] = []
  for (const q of value) {
    if (!q || typeof q.id !== 'string' || !q.id || ['__proto__', 'constructor', 'prototype'].includes(q.id) || ids.has(q.id) || typeof q.question !== 'string' || !q.question.trim()) return []
    ids.add(q.id)
    const labels = new Set<string>()
    const options: AgentQuestion['options'] = []
    if (Array.isArray(q.options)) {
      for (const opt of q.options) {
        if (typeof opt?.label !== 'string' || !opt.label.trim() || labels.has(opt.label)) continue
        labels.add(opt.label)
        options.push({ label: opt.label, description: typeof opt.description === 'string' ? opt.description : undefined })
      }
    }
    const recommended = Number.isInteger(q.recommended) ? q.options?.[q.recommended]?.label : undefined
    questions.push({
      id: q.id, question: q.question, header: typeof q.header === 'string' ? q.header : undefined, options,
      multiSelect: q.multi === true, allowOther: true, required: q.multi !== true,
      defaultAnswers: labels.has(recommended) ? [recommended] : undefined
    })
  }
  return questions
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content
    .map((c) => {
      const part = c as Json
      if (part.type === 'text') return String(part.text ?? '')
      if (part.type === 'image') return '[image]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Parses pi's RPC stream (`--mode rpc`), which oh-my-pi extends (`--mode rpc-ui`): session events
 * shared with `--mode json`, responses to Studio's commands, and extension dialogs, through which
 * oh-my-pi asks before running a tool.
 */
export class PiRpcParser {
  settled = false
  sawFrame = false
  ok = true
  aborted = false
  sessionId = ''
  private started = false
  readonly pending = new Map<string, PendingDialog>()
  private message = 0
  private turnId = Math.random().toString(36).slice(2, 10)
  /** Tool calls started and not yet finished, by id, for linking approval dialogs to their call. */
  private running = new Map<string, { name: string; args: unknown }>()
  private concealedToolResults = new Set<string>()
  private usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 }
  private tokens = 0
  /** Replies to dialogs Studio cannot show; the adapter writes them to stdin. */
  autoReply: (obj: Json) => void = () => undefined

  constructor(
    private readonly sink: TurnSink,
    private readonly agent: string
  ) {}

  line(raw: string): void {
    const msg = parseJson(raw)
    if (!msg || this.settled) return
    this.sawFrame ||= typeof msg.type === 'string'
    switch (msg.type) {
      case 'response':
        return this.response(msg)
      case 'agent_start':
        this.started = true
        return
      case 'message_start':
        if (((msg.message ?? {}) as Json).role === 'assistant') this.message++
        return
      case 'message_update':
        return this.update(msg)
      case 'message_end':
        return this.messageEnd((msg.message ?? {}) as Json)
      case 'tool_execution_start':
        return this.toolStart(msg)
      case 'tool_execution_end':
        return this.toolEnd(msg)
      case 'extension_ui_request':
        return this.dialog(msg)
      case 'extension_error':
        this.sink.emit({ kind: 'notice', level: 'warning', text: `Extension error (${String(msg.event ?? '')}): ${String(msg.error ?? '')}` })
        return
      case 'auto_retry_end':
        if (msg.success === false && msg.finalError) this.sink.emit({ kind: 'notice', level: 'error', text: String(msg.finalError) })
        return
      // pi ends a prompt with agent_settled; oh-my-pi with prompt_result and session_settled.
      case 'agent_settled':
        return this.settle(Boolean(msg.aborted))
      case 'prompt_result':
        if (msg.id === PROMPT_ID) this.settle(msg.status === 'aborted' || msg.status === 'cancelled', msg.status === 'failed' || msg.status === 'error')
        return
      case 'session_settled':
        if (this.started) this.settle(false)
        return
      default:
        return
    }
  }

  private block(index: unknown, kind: string): string {
    return `${this.turnId}:${this.message}:${String(index ?? 0)}:${kind}`
  }

  private response(msg: Json): void {
    if (msg.success === false) {
      const text = String(msg.error ?? `${String(msg.command ?? 'command')} failed`)
      if (msg.id === PROMPT_ID) {
        this.sink.emit({ kind: 'notice', level: 'error', text })
        this.ok = false
        this.settle(false)
      }
      return
    }
    if (msg.id === STATE_ID) {
      const data = (msg.data ?? {}) as Json
      const model = (data.model ?? {}) as Json
      this.sessionId = String(data.sessionId ?? '')
      if (this.sessionId) this.sink.nativeSession(this.sessionId)
      this.sink.emit({
        kind: 'session.started',
        agent: this.agent,
        model: model.id ? `${String(model.provider ?? '')}/${String(model.id)}`.replace(/^\//, '') : undefined,
        nativeSessionId: this.sessionId || undefined,
        cwd: ''
      })
    } else if (msg.id === PROMPT_ID && ((msg.data ?? {}) as Json).disposition === 'handled') {
      // An extension command consumed the prompt; no run follows.
      this.settle(false)
    }
  }

  private update(msg: Json): void {
    const ev = (msg.assistantMessageEvent ?? {}) as Json
    if (ev.type === 'text_delta' && ev.delta) {
      this.sink.emit({ kind: 'assistant.delta', blockId: this.block(ev.contentIndex, 'text'), text: String(ev.delta) })
    } else if (ev.type === 'thinking_delta' && ev.delta) {
      this.sink.emit({ kind: 'assistant.delta', blockId: this.block(ev.contentIndex, 'thinking'), text: String(ev.delta), thinking: true })
    }
    const u = (msg.usage ?? {}) as Json
    const total = Number(u.totalTokens ?? 0)
    if (total) this.sink.emit({ kind: 'turn.progress', tokens: this.tokens + total })
  }

  private messageEnd(message: Json): void {
    if (message.role !== 'assistant') return
    const content = Array.isArray(message.content) ? (message.content as Json[]) : []
    content.forEach((block, i) => {
      if (block.type === 'text' && String(block.text ?? '').trim()) {
        this.sink.emit({ kind: 'assistant.text', blockId: this.block(i, 'text'), text: String(block.text) })
      } else if (block.type === 'thinking' && String(block.thinking ?? '').trim()) {
        this.sink.emit({ kind: 'thinking', blockId: this.block(i, 'thinking'), text: String(block.thinking) })
      }
    })
    const u = (message.usage ?? {}) as Json
    this.usage.inputTokens += Number(u.input ?? 0) + Number(u.cacheWrite ?? 0)
    this.usage.outputTokens += Number(u.output ?? 0)
    this.usage.cacheReadTokens += Number(u.cacheRead ?? 0)
    this.usage.costUsd += Number(((u.cost ?? {}) as Json).total ?? 0)
    this.tokens += Number(u.totalTokens ?? 0)
    if (message.stopReason === 'error' && message.errorMessage) {
      this.ok = false
      this.sink.emit({ kind: 'notice', level: 'error', text: String(message.errorMessage) })
    }
  }

  private toolStart(msg: Json): void {
    const callId = String(msg.toolCallId ?? '')
    const name = String(msg.toolName ?? 'tool')
    const args = msg.args ?? {}
    this.running.set(callId, { name, args })
    this.sink.emit({
      kind: 'tool.call',
      callId,
      name,
      toolKind: classifyTool(name),
      title: toolTitle(name, args) || String(msg.intent ?? ''),
      // The corresponding form request provides the question fields, with password defaults omitted.
      input: this.agent === 'omp' && name === 'ask' ? {} : args
    })
    const todos = ((args ?? {}) as Json).todos
    if (classifyTool(name) === 'todo' && Array.isArray(todos)) {
      this.sink.emit({
        kind: 'todo.update',
        items: todos.map((t): TodoItem => {
          const item = t as Json
          const s = String(item.status ?? '')
          const status = s === 'completed' || s === 'done' ? 'completed' : s === 'in_progress' || s === 'active' ? 'in_progress' : 'pending'
          return { content: String(item.content ?? item.text ?? item.title ?? ''), status }
        })
      })
    }
  }

  private toolEnd(msg: Json): void {
    const callId = String(msg.toolCallId ?? '')
    this.running.delete(callId)
    const result = (msg.result ?? {}) as Json
    const output = this.concealedToolResults.delete(callId) ? REDACTED_ANSWER : contentText(result.content ?? result)
    this.sink.emit({ kind: 'tool.result', callId, output, isError: Boolean(msg.isError) })
  }

  private dialog(msg: Json): void {
    const id = String(msg.id ?? '')
    const method = String(msg.method ?? '')
    if (method === 'notify') {
      const level = msg.notifyType === 'error' ? 'error' : msg.notifyType === 'warning' ? 'warning' : 'info'
      this.sink.emit({ kind: 'notice', level, text: String(msg.message ?? '') })
      return
    }
    if (method === 'cancel') {
      this.dismiss(String(msg.targetId ?? ''))
      return
    }
    if (!id || this.pending.has(id)) return
    if (!['select', 'confirm', 'input', 'editor', 'ask', 'form'].includes(method)) return
    const title = typeof msg.title === 'string' ? msg.title : ''
    const message = typeof msg.message === 'string' ? msg.message : undefined
    const options = Array.isArray(msg.options) ? msg.options.filter((opt): opt is string => typeof opt === 'string' && !!opt.trim()) : []
    // Only the documented oh-my-pi tool prompt is an approval. A regular yes/no dialog still asks a question.
    const tool = this.agent === 'omp' && (method === 'select' || method === 'confirm') ? /^Allow tool:\s*(\S+)/i.exec(title)?.[1] : undefined
    const call = tool ? [...this.running.entries()].reverse().find(([, running]) => running.name === tool) : undefined
    const deadline = this.agent === 'pi' && typeof msg.timeout === 'number' && msg.timeout > 0 && msg.timeout <= 2_147_483_647
      ? setTimeout(() => this.dismiss(id), msg.timeout).unref() : undefined
    if (tool) {
      this.pending.set(id, { method, options, deadline })
      this.sink.emit({
        kind: 'permission.request', requestId: id, callId: call?.[0], toolName: tool,
        title: call ? toolTitle(call[1].name, call[1].args) || title : [title, message].filter(Boolean).join('\n'),
        input: call?.[1].args ?? { question: title, message, options }
      })
      return
    }
    const form = method === 'form' ? parsePiForm(msg.html) : undefined
    const choices = method === 'confirm' ? CONFIRM_OPTIONS : options
    const questionText = title || message
    const optionDetails = Array.isArray(msg.optionDetails) ? msg.optionDetails : []
    const questions: AgentQuestion[] = method === 'form' ? form?.questions ?? [] : method === 'ask' ? askQuestions(msg.questions) :
      questionText && (method !== 'select' || choices.length) ? [{
        id: '0', question: questionText, details: title ? message : undefined,
        options: choices.map((label, index) => ({
          label, description: typeof optionDetails[index]?.description === 'string' ? optionDetails[index].description : undefined
        })),
        allowOther: method === 'input' || method === 'editor',
        multiline: method === 'editor',
        required: method !== 'editor',
        placeholder: typeof msg.placeholder === 'string' ? msg.placeholder : undefined,
        secret: msg.secret === true,
        defaultAnswers: msg.secret !== true && typeof msg.prefill === 'string' ? [msg.prefill] : undefined
      }] : []
    if (!questions.length) {
      clearTimeout(deadline)
      this.autoReply({ type: 'extension_ui_response', id, cancelled: true })
      this.sink.emit({ kind: 'notice', level: 'warning', text: 'This agent question could not be displayed.' })
      return
    }
    // oh-my-pi serializes ask forms in tool call order, even if their calls were scheduled together.
    const questionCall = [...this.running.entries()].find(([, running]) => running.name === 'ask')
    if (questionCall && questions.some((q) => q.secret)) this.concealedToolResults.add(questionCall[0])
    this.pending.set(id, { method, options, questions, form, deadline })
    this.sink.emit({
      kind: 'permission.request', requestId: id, callId: questionCall?.[0],
      toolName: 'question', title: questions[0].question, input: {}, questions
    })
  }

  /** The `extension_ui_response` answering a pending dialog. */
  reply(requestId: string, allow: boolean, always?: boolean, answers?: Record<string, string[]>): Json | null {
    const d = this.pending.get(requestId)
    if (!d) return null
    const reply = this.dialogResponse(requestId, d, allow, always, answers)
    if (d.questions && allow && reply.cancelled === true) throw new Error('Check the question values and try again.')
    this.pending.delete(requestId)
    clearTimeout(d.deadline)
    return reply
  }

  private dialogResponse(requestId: string, d: PendingDialog, allow: boolean, always?: boolean, answers?: Record<string, string[]>): Json {
    const response = { type: 'extension_ui_response', id: requestId }
    const cancelled = { ...response, cancelled: true }
    if (d.questions) {
      if (!allow) return cancelled
      const given = cleanAnswers(answers)
      if (d.form) {
        const data = d.form.submit(given)
        return data ? { ...response, data } : cancelled
      }
      if (d.method === 'ask') {
        const rows = d.questions.map((question) => {
          const values = given[question.id] ?? []
          const selectedOptions = [...new Set(values.filter((value) => question.options.some((option) => option.label === value)))]
          const custom = values.filter((value) => !question.options.some((option) => option.label === value))
          if (custom.length > 1 || (!question.multiSelect && selectedOptions.length + custom.length !== 1)) return undefined
          return { id: question.id, selectedOptions, ...(custom.length ? { customInput: custom[0] } : {}) }
        })
        return rows.every((row) => row !== undefined) ? { ...response, answers: rows } : cancelled
      }
      const values = given['0'] ?? []
      if (d.method === 'editor' && !values.length) return { ...response, value: '' }
      if (values.length !== 1) return cancelled
      const value = values[0]
      if (d.method === 'confirm') return CONFIRM_OPTIONS.includes(value) ? { ...response, confirmed: value === 'Yes' } : cancelled
      if (d.method === 'select' && !d.options.includes(value)) return cancelled
      return { ...response, value }
    }
    if (d.method === 'confirm') return { ...response, confirmed: allow }
    const find = (re: RegExp): string | undefined => d.options.find((o) => re.test(o))
    const value = allow
      ? (always && d.options.find((option) => APPROVE.test(option) && /session|always/i.test(option))) || find(APPROVE)
      : find(DENY)
    return value === undefined ? cancelled : { ...response, value }
  }

  dismiss(requestId: string): void {
    const dialog = this.pending.get(requestId)
    if (!dialog) return
    clearTimeout(dialog.deadline)
    this.pending.delete(requestId)
    this.sink.emit({ kind: 'permission.resolved', requestId, allow: false })
  }

  closeDialogs(): void {
    for (const id of this.pending.keys()) this.dismiss(id)
  }

  private settle(aborted: boolean, failed = false): void {
    if (this.settled) return
    this.settled = true
    this.closeDialogs()
    this.aborted = aborted
    if (failed) this.ok = false
    this.sink.emit({
      kind: 'turn.completed',
      ok: this.ok && !aborted,
      usage: this.usage,
      summary: aborted ? 'interrupted' : undefined
    })
  }
}

const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Thinking levels a model accepts: oh-my-pi lists them; pi gives a map of changes to its default set. */
function modelEfforts(m: Json): string[] | undefined {
  const listed = ((m.thinking ?? {}) as Json).efforts
  if (Array.isArray(listed)) return listed.map(String)
  if (!m.reasoning) return undefined
  const levels = new Set(['off', 'minimal', 'low', 'medium', 'high'])
  for (const [k, v] of Object.entries((m.thinkingLevelMap ?? {}) as Json)) {
    if (v === null) levels.delete(k)
    else levels.add(k)
  }
  return EFFORTS.filter((e) => levels.has(e))
}

/** The `get_available_models` response as Studio's model list, grouped by provider. */
export function piModels(list: unknown, defaultEffort?: string): ModelInfo[] {
  if (!Array.isArray(list) || !list.length) return []
  const models = list.flatMap((raw): ModelInfo[] => {
    const m = raw as Json
    const id = String(m.id ?? '')
    const provider = String(m.provider ?? '')
    if (!id) return []
    const efforts = modelEfforts(m)
    return [
      {
        id: provider ? `${provider}/${id}` : id,
        label: String(m.name ?? id),
        model: id,
        group: provider || undefined,
        efforts: efforts?.length ? efforts : undefined,
        defaultEffort: efforts?.includes(defaultEffort ?? '') ? defaultEffort : undefined
      }
    ]
  })
  return [{ id: '', label: 'Default' }, ...models]
}

/** What differs between pi and oh-my-pi. */
interface PiFlavour {
  id: string
  name: string
  binary: string
  mode: 'rpc' | 'rpc-ui'
  /** Flags for the permission mode and project trust. */
  permission(mode: PermissionMode): string[]
  session(req: TurnRequest): string[]
  extra: string[]
  supportsApproval: boolean
  takesSessionId: boolean
  inspectArgs: string[]
}

export function piArgs(flavour: PiFlavour, req: TurnRequest): string[] {
  const args = ['--mode', flavour.mode, ...flavour.extra, ...flavour.permission(req.permissionMode), ...flavour.session(req)]
  if (req.model) args.push('--model', req.model)
  if (req.effort) args.push('--thinking', req.effort)
  if (req.systemAppend) args.push('--append-system-prompt', req.systemAppend)
  args.push(...splitArgs(req.settings.extraArgs))
  return args
}

function inspectPi(flavour: PiFlavour): (binary: string, env: NodeJS.ProcessEnv) => Promise<AgentInspection> {
  return (binary, env) => {
    let effort: string | undefined
    return askCli<AgentInspection>(
      binary,
      flavour.inspectArgs,
      env,
      (msg) => {
        if (msg.type !== 'response') return undefined
        const data = (msg.data ?? {}) as Json
        if (msg.id === 'state') effort = typeof data.thinkingLevel === 'string' ? data.thinkingLevel : undefined
        if (msg.id !== 'models') return undefined
        return { models: msg.success ? piModels(data.models, effort) : [] }
      },
      { first: [{ id: 'state', type: 'get_state' }, { id: 'models', type: 'get_available_models' }], timeoutMs: 20_000 }
    ).then((r) => r ?? { models: [] })
  }
}

function piAdapter(flavour: PiFlavour): AgentAdapter {
  const { id, name } = flavour
  return {
    id,
    name,
    binaryNames: [flavour.binary],
    route: 'RPC',
    supportsApproval: flavour.supportsApproval,
    supportsResume: true,
    takesSessionId: flavour.takesSessionId,
    systemPromptEachTurn: true,
    versionArgs: ['--version'],
    models: [{ id: '', label: 'Default' }],
    inspect: inspectPi(flavour),
    start(req: TurnRequest, sink: TurnSink): Turn {
      const parser = new PiRpcParser(sink, id)
      const { child, started: admitted, exited, beginStop, after, finish, stop } = spawnLines(req.binary, piArgs(flavour, req), req.cwd, req.env, (l) => {
        const starting = !parser.sawFrame
        const was = parser.settled
        parser.line(l)
        if (starting && parser.sawFrame) cancelStartup()
        // Settled: closing stdin asks for an orderly shutdown; a CLI that lingers is stopped.
        if (!was && parser.settled) finish()
      })
      const cancelStartup = after(30_000, () => finish())
      const send = (obj: Json): void => {
        if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(JSON.stringify(obj) + '\n')
      }
      parser.autoReply = send
      send({ id: STATE_ID, type: 'get_state' })
      if (id === 'omp') send({ id: 'studio-enable-ask-dialog', type: 'set_ask_dialog', enabled: true })
      send({ id: PROMPT_ID, type: 'prompt', message: req.prompt })

      let interrupted = false
      const done = exited.then(({ code, signal, stderr }) => {
        parser.closeDialogs()
        if (parser.settled) return
        if (!interrupted) {
          const tail = stderrTail(stderr)
          sink.emit({
            kind: 'notice',
            level: 'error',
            text: `${name} exited (${signal ?? code ?? 'unknown'})${tail ? `:\n${tail}` : ''}`,
            code: 'agentExited',
            vars: { agent: name, status: String(signal ?? code ?? '?'), tail }
          })
        }
        sink.emit({ kind: 'turn.completed', ok: false, summary: interrupted ? 'interrupted' : undefined })
      })

      return {
        interrupt() {
          if (interrupted) return
          interrupted = true
          cancelStartup()
          beginStop()
          for (const requestId of [...parser.pending.keys()]) {
            const reply = parser.reply(requestId, false)
            if (reply) send(reply)
            sink.emit({ kind: 'permission.resolved', requestId, allow: false })
          }
          send({ type: 'abort' })
          stop()
        },
        respondPermission(requestId, allow, always, answers) {
          const questions = parser.pending.get(requestId)?.questions
          const reply = parser.reply(requestId, allow, always, answers)
          if (!reply) return
          send(reply)
          if (!questions) sink.emit({ kind: 'permission.resolved', requestId, allow, always })
          else {
            const answered = reply.cancelled !== true
            const given = cleanAnswers(answers)
            const recorded = Object.fromEntries(questions.flatMap((q) =>
              given[q.id]?.length ? [[q.id, q.secret ? [REDACTED_ANSWER] : given[q.id]]] : []
            ))
            sink.emit({ kind: 'permission.resolved', requestId, allow: answered, ...(answered ? { answers: recorded } : {}) })
          }
        },
        admitted,
        done
      }
    }
  }
}

/**
 * pi has no approval step (tools run with the user's permissions); plan mode keeps it to the
 * read-only tools. `--approve` trusts the project's own resources, which is how pi loads the
 * skills Studio installs in `.agents/skills`.
 */
export const piAgentAdapter: AgentAdapter = piAdapter({
  id: 'pi',
  name: 'Pi',
  binary: 'pi',
  mode: 'rpc',
  permission: (mode) => (mode === 'plan' ? ['--tools', 'read,grep,find,ls'] : []),
  session: (req) =>
    req.ephemeral ? ['--no-session'] : req.resumeId ? ['--session-id', req.resumeId] : req.newSessionId ? ['--session-id', req.newSessionId] : [],
  extra: ['--approve'],
  supportsApproval: false,
  takesSessionId: true,
  inspectArgs: ['--mode', 'rpc', '--no-session', '--offline']
})

const OMP_APPROVAL: Record<PermissionMode, string> = {
  ask: 'always-ask',
  acceptEdits: 'write',
  plan: 'always-ask',
  bypass: 'yolo'
}

/**
 * oh-my-pi asks before tool calls through rpc-ui dialogs, per its approval mode. Its plan mode is
 * for the terminal only, so plan keeps it to the read-only tools.
 */
export const ompAdapter: AgentAdapter = piAdapter({
  id: 'omp',
  name: 'oh-my-pi',
  binary: 'omp',
  mode: 'rpc-ui',
  permission: (mode) => ['--approval-mode', OMP_APPROVAL[mode], ...(mode === 'plan' ? ['--tools', 'read,glob,grep,web_search,todo'] : [])],
  session: (req) => (req.ephemeral ? ['--no-session'] : req.resumeId ? ['--resume', req.resumeId] : []),
  // Not --no-ui: that also turns off the tool approval dialogs.
  extra: ['--no-title'],
  supportsApproval: true,
  takesSessionId: false,
  inspectArgs: ['--mode', 'rpc', '--no-session', '--no-title']
})
