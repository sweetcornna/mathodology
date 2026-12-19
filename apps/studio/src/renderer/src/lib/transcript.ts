import type { AgentQuestion, ArtifactKind, FileChange, NoticeCode, SessionEvent, TodoItem, ToolKind, Usage, VersionOrigin } from '@shared/types'

export interface ToolNode {
  callId: string
  name: string
  toolKind: ToolKind
  title: string
  input: unknown
  changes?: FileChange[]
  result?: { output: string; isError: boolean }
  /** The turn ended without a recorded result; this is not a successful result. */
  stopped?: boolean
  children: ToolNode[]
  /** Sub-agent prose, for Task calls. */
  notes: string[]
}

export interface PermissionItem {
  requestId: string
  toolName: string
  title: string
  input: unknown
  /** The agent asks the user to answer rather than to approve. */
  questions?: AgentQuestion[]
  questionTransport?: 'message'
  resolved?: { allow: boolean; always?: boolean; answers?: Record<string, string[]> }
}

export type Item =
  | { type: 'user'; key: string; text: string; attachments: string[]; ts: number }
  | { type: 'text'; key: string; text: string }
  | { type: 'thinking'; key: string; text: string }
  | { type: 'tools'; key: string; tools: ToolNode[] }
  | { type: 'permission'; key: string; perm: PermissionItem }
  | { type: 'notice'; key: string; level: 'info' | 'warning' | 'error'; text: string; code?: NoticeCode; vars?: Record<string, string> }
  | { type: 'turn'; key: string; ok: boolean; durationMs?: number; usage?: Partial<Usage>; summary?: string }
  | { type: 'changes'; key: string; files: FileStat[] }
  | { type: 'generated'; key: string; files: GeneratedFile[] }

/** An artifact version produced during one turn, for the card row under that turn. */
export interface GeneratedFile {
  artifactId: string
  rel: string
  v: number
  kind: ArtifactKind
  origin: VersionOrigin
  added?: number
  removed?: number
}

export interface FileStat {
  path: string
  added: number
  removed: number
  created: boolean
}

export interface Transcript {
  items: Item[]
  todos: TodoItem[]
  /** Unresolved permission requests, newest last. */
  pending: PermissionItem[]
  /** The newest tool call that has not finished. */
  runningTool?: ToolNode
}

function lines(s: unknown): number {
  const t = String(s ?? '')
  return t ? t.replace(/\n$/, '').split('\n').length : 0
}

/** Line-level stats for a file-changing tool call, from its input or its unified diff. */
export function fileStats(node: ToolNode): FileStat[] {
  const i = (node.input ?? {}) as Record<string, unknown>
  if (node.changes?.length) {
    return node.changes.map((c) => {
      let added = 0
      let removed = 0
      for (const l of (c.diff ?? '').split('\n')) {
        if (l.startsWith('+') && !l.startsWith('+++')) added++
        else if (l.startsWith('-') && !l.startsWith('---')) removed++
      }
      return { path: c.path, added, removed, created: c.kind === 'add' }
    })
  }
  const path = String(i.file_path ?? i.path ?? i.notebook_path ?? '')
  if (!path) return []
  if (node.name === 'Write' || node.name === 'write_file') return [{ path, added: lines(i.content), removed: 0, created: true }]
  if (node.name === 'MultiEdit' && Array.isArray(i.edits)) {
    const edits = i.edits as Record<string, unknown>[]
    return [
      {
        path,
        added: edits.reduce((n, e) => n + lines(e.new_string), 0),
        removed: edits.reduce((n, e) => n + lines(e.old_string), 0),
        created: false
      }
    ]
  }
  if (node.toolKind === 'edit') return [{ path, added: lines(i.new_string), removed: lines(i.old_string), created: false }]
  return []
}

function mergeStats(nodes: ToolNode[]): FileStat[] {
  const map = new Map<string, FileStat>()
  for (const n of nodes) {
    if (!n.result || n.result.isError) continue
    for (const f of fileStats(n)) {
      const prev = map.get(f.path)
      if (prev) {
        prev.added += f.added
        prev.removed += f.removed
      } else map.set(f.path, { ...f })
    }
  }
  return [...map.values()]
}

/**
 * Fold persisted events into display items. Consecutive tool calls are grouped so a burst of
 * reads and searches reads as one step list, the way agent transcripts are usually skimmed.
 */
export function buildTranscript(events: SessionEvent[]): Transcript {
  const items: Item[] = []
  const tools = new Map<string, ToolNode>()
  const perms = new Map<string, PermissionItem>()
  let todos: TodoItem[] = []
  let turnEdits: ToolNode[] = []
  let turnTools: ToolNode[] = []
  let turnArtifacts = new Map<string, GeneratedFile>()
  let runningTool: ToolNode | undefined
  let messageQuestion: PermissionItem | undefined

  const lastGroup = (): Extract<Item, { type: 'tools' }> | null => {
    const last = items[items.length - 1]
    return last?.type === 'tools' ? last : null
  }

  for (const e of events) {
    switch (e.kind) {
      case 'user.message':
        messageQuestion = undefined
        items.push({ type: 'user', key: `u${e.seq}`, text: e.text, attachments: e.attachments, ts: e.ts })
        break
      case 'assistant.text':
        if (e.parentCallId) {
          tools.get(e.parentCallId)?.notes.push(e.text)
          break
        }
        items.push({ type: 'text', key: `t${e.seq}`, text: e.text })
        break
      case 'thinking':
        items.push({ type: 'thinking', key: `k${e.seq}`, text: e.text })
        break
      case 'tool.call': {
        const node: ToolNode = {
          callId: e.callId,
          name: e.name,
          toolKind: e.toolKind,
          title: e.title,
          input: e.input,
          changes: e.changes,
          children: [],
          notes: []
        }
        tools.set(e.callId, node)
        turnTools.push(node)
        if (e.toolKind === 'edit' || e.toolKind === 'write') turnEdits.push(node)
        runningTool = node
        const parent = e.parentCallId ? tools.get(e.parentCallId) : undefined
        if (parent) {
          parent.children.push(node)
          break
        }
        if (e.toolKind === 'todo') break // shown as the task list instead
        const group = lastGroup()
        if (group) group.tools.push(node)
        else items.push({ type: 'tools', key: `g${e.seq}`, tools: [node] })
        break
      }
      case 'tool.result': {
        const node = tools.get(e.callId)
        if (node) {
          node.result = { output: e.output, isError: e.isError }
          delete node.stopped
        }
        if (runningTool && runningTool.callId === e.callId) runningTool = undefined
        break
      }
      case 'todo.update':
        todos = e.items
        break
      case 'permission.request': {
        const perm: PermissionItem = {
          requestId: e.requestId,
          toolName: e.toolName,
          title: e.title,
          input: e.input,
          questions: e.questions,
          questionTransport: e.questionTransport
        }
        // Chat questions are already shown as assistant text. The dock adds a reply field.
        if (perm.questionTransport === 'message') messageQuestion = perm
        else {
          perms.set(e.requestId, perm)
          items.push({ type: 'permission', key: `p${e.seq}`, perm })
        }
        break
      }
      case 'permission.resolved': {
        if (messageQuestion?.requestId === e.requestId) messageQuestion = undefined
        const perm = perms.get(e.requestId)
        if (perm) perm.resolved = { allow: e.allow, always: e.always, answers: e.answers }
        break
      }
      case 'notice':
        items.push({ type: 'notice', key: `n${e.seq}`, level: e.level, text: e.text, code: e.code, vars: e.vars })
        break
      case 'artifact.version':
        // Later versions in the same turn replace earlier ones; the card shows the newest.
        turnArtifacts.delete(e.artifactId)
        turnArtifacts.set(e.artifactId, { artifactId: e.artifactId, rel: e.rel, v: e.v, kind: e.artifactKind, origin: e.origin })
        break
      case 'turn.completed': {
        for (const node of turnTools) {
          if (!node.result) node.stopped = true
        }
        turnTools = []
        const files = mergeStats(turnEdits)
        if (turnArtifacts.size) {
          const stats = new Map(files.map((f) => [f.path.split(/[\\/]/).slice(-2).join('/'), f]))
          const generated = [...turnArtifacts.values()].map((g) => {
            const s = stats.get(g.rel.split('/').slice(-2).join('/'))
            return s ? { ...g, added: s.added, removed: s.removed } : g
          })
          items.push({ type: 'generated', key: `a${e.seq}`, files: generated })
        } else if (files.length) items.push({ type: 'changes', key: `c${e.seq}`, files })
        turnEdits = []
        turnArtifacts = new Map()
        runningTool = undefined
        items.push({ type: 'turn', key: `d${e.seq}`, ok: e.ok, durationMs: e.durationMs, usage: e.usage, summary: e.summary })
        break
      }
      default:
        break
    }
  }
  const pending = [...perms.values()].filter((p) => !p.resolved)
  if (messageQuestion) pending.push(messageQuestion)
  return { items, todos, pending, runningTool }
}

const EMPTY_TRANSCRIPT: Transcript = { items: [], todos: [], pending: [] }
const byEventsRef = new WeakMap<SessionEvent[], Transcript>()
const folds = new Map<string, FoldState>()
const latest = new Map<string, Transcript>()

function strArrEq(a: string[], b: string[]): boolean {
  return a === b || (a.length === b.length && a.every((v, i) => v === b[i]))
}

function recordStrArrEq(a?: Record<string, string[]>, b?: Record<string, string[]>): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] !== undefined && strArrEq(a[k], b[k]))
}

function permEqual(a: PermissionItem, b: PermissionItem): boolean {
  if (a === b) return true
  if (a.requestId !== b.requestId || a.toolName !== b.toolName || a.title !== b.title || a.input !== b.input ||
      a.questions !== b.questions || a.questionTransport !== b.questionTransport) return false
  if (a.resolved === b.resolved) return true
  if (!a.resolved || !b.resolved) return false
  return (
    a.resolved.allow === b.resolved.allow &&
    a.resolved.always === b.resolved.always &&
    recordStrArrEq(a.resolved.answers, b.resolved.answers)
  )
}

/** Mutable working state of the incremental fold; snapshots handed to callers never alias `items`. */
interface FoldState {
  events: SessionEvent[]
  items: Item[]
  tools: Map<string, ToolNode>
  /** child call id → parent call id, for calls nested inside a Task tool. */
  parents: Map<string, string>
  perms: Map<string, PermissionItem>
  todos: TodoItem[]
  turnEdits: ToolNode[]
  turnTools: ToolNode[]
  turnArtifacts: Map<string, GeneratedFile>
  runningTool?: ToolNode
  messageQuestion?: PermissionItem
  /** Top-level call id → index of the tool group item holding it (indices are stable). */
  topIndexByCall: Map<string, number>
  /** Request id → index of its permission item. */
  permIndexById: Map<string, number>
}

function newFold(events: SessionEvent[]): FoldState {
  return {
    events,
    items: [],
    tools: new Map(),
    parents: new Map(),
    perms: new Map(),
    todos: [],
    turnEdits: [],
    turnTools: [],
    turnArtifacts: new Map(),
    topIndexByCall: new Map(),
    permIndexById: new Map()
  }
}

function replaceToolIn(list: ToolNode[], callId: string, node: ToolNode): void {
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.callId === callId) list[i] = node
  }
}

/**
 * Replace one tool node with an updated copy, cloning only the path to its root and the group
 * item that holds the root, so every untouched item and ToolNode keeps its object identity.
 */
function updateToolNode(state: FoldState, callId: string, change: (node: ToolNode) => ToolNode, bulk = false): void {
  const node = state.tools.get(callId)
  if (!node) return
  if (bulk) {
    // During initial bulk hydration, mutate nodes in place to stay O(n) instead of copying per event.
    const next = change(node)
    Object.assign(node, next)
    if (!next.stopped) delete node.stopped
    if (state.runningTool?.callId === callId) state.runningTool = node
    return
  }
  let curId = callId
  let cur = change(node)
  state.tools.set(curId, cur)
  replaceToolIn(state.turnTools, curId, cur)
  replaceToolIn(state.turnEdits, curId, cur)
  if (state.runningTool?.callId === curId) state.runningTool = cur
  let parentId = state.parents.get(curId)
  while (parentId !== undefined) {
    const parent = state.tools.get(parentId)
    if (!parent) break
    const children = parent.children.map((child) => (child.callId === curId ? cur : child))
    cur = { ...parent, children }
    curId = parentId
    state.tools.set(curId, cur)
    replaceToolIn(state.turnTools, curId, cur)
    replaceToolIn(state.turnEdits, curId, cur)
    if (state.runningTool?.callId === curId) state.runningTool = cur
    parentId = state.parents.get(curId)
  }
  const idx = state.topIndexByCall.get(curId)
  if (idx === undefined) return
  const item = state.items[idx]
  if (item?.type !== 'tools') return
  state.items[idx] = { ...item, tools: item.tools.map((tool) => (tool.callId === curId ? cur : tool)) }
}

/** Apply one persisted event to the fold; mirrors buildTranscript case for case. */
function foldEvent(state: FoldState, e: SessionEvent, bulk = false): void {
  const push = (item: Item): void => {
    state.items.push(item)
  }
  switch (e.kind) {
    case 'user.message':
      state.messageQuestion = undefined
      push({ type: 'user', key: `u${e.seq}`, text: e.text, attachments: e.attachments, ts: e.ts })
      break
    case 'assistant.text':
      if (e.parentCallId) {
        if (state.tools.has(e.parentCallId)) {
          if (bulk) state.tools.get(e.parentCallId)!.notes.push(e.text)
          else updateToolNode(state, e.parentCallId, (n) => ({ ...n, notes: [...n.notes, e.text] }))
        }
        break
      }
      push({ type: 'text', key: `t${e.seq}`, text: e.text })
      break
    case 'thinking':
      push({ type: 'thinking', key: `k${e.seq}`, text: e.text })
      break
    case 'tool.call': {
      const node: ToolNode = {
        callId: e.callId,
        name: e.name,
        toolKind: e.toolKind,
        title: e.title,
        input: e.input,
        changes: e.changes,
        children: [],
        notes: []
      }
      state.tools.set(e.callId, node)
      state.turnTools.push(node)
      if (e.toolKind === 'edit' || e.toolKind === 'write') state.turnEdits.push(node)
      state.runningTool = node
      const parent = e.parentCallId ? state.tools.get(e.parentCallId) : undefined
      if (parent && e.parentCallId) {
        state.parents.set(e.callId, e.parentCallId)
        if (bulk) parent.children.push(node)
        else updateToolNode(state, e.parentCallId, (p) => ({ ...p, children: [...p.children, node] }))
        break
      }
      if (e.toolKind === 'todo') break // shown as the task list instead
      const last = state.items[state.items.length - 1]
      if (last?.type === 'tools') {
        const idx = state.items.length - 1
        if (bulk) last.tools.push(node)
        else state.items[idx] = { ...last, tools: [...last.tools, node] }
        state.topIndexByCall.set(e.callId, idx)
      } else {
        state.topIndexByCall.set(e.callId, state.items.length)
        push({ type: 'tools', key: `g${e.seq}`, tools: [node] })
      }
      break
    }
    case 'tool.result': {
      if (state.tools.has(e.callId)) {
        updateToolNode(state, e.callId, (n) => {
          const next: ToolNode = { ...n, result: { output: e.output, isError: e.isError } }
          delete next.stopped
          return next
        }, bulk)
      }
      if (state.runningTool?.callId === e.callId) state.runningTool = undefined
      break
    }
    case 'todo.update':
      state.todos = e.items
      break
    case 'permission.request': {
      const perm: PermissionItem = {
        requestId: e.requestId,
        toolName: e.toolName,
        title: e.title,
        input: e.input,
        questions: e.questions,
        questionTransport: e.questionTransport
      }
      // Chat questions are already shown as assistant text. The dock adds a reply field.
      if (perm.questionTransport === 'message') state.messageQuestion = perm
      else {
        state.perms.set(e.requestId, perm)
        state.permIndexById.set(e.requestId, state.items.length)
        push({ type: 'permission', key: `p${e.seq}`, perm })
      }
      break
    }
    case 'permission.resolved': {
      if (state.messageQuestion?.requestId === e.requestId) state.messageQuestion = undefined
      const perm = state.perms.get(e.requestId)
      if (perm) {
        const next: PermissionItem = { ...perm, resolved: { allow: e.allow, always: e.always, answers: e.answers } }
        state.perms.set(e.requestId, next)
        const idx = state.permIndexById.get(e.requestId)
        if (idx !== undefined) {
          const item = state.items[idx]
          if (item?.type === 'permission') state.items[idx] = { ...item, perm: next }
        }
      }
      break
    }
    case 'notice':
      push({ type: 'notice', key: `n${e.seq}`, level: e.level, text: e.text, code: e.code, vars: e.vars })
      break
    case 'artifact.version':
      // Later versions in the same turn replace earlier ones; the card shows the newest.
      state.turnArtifacts.delete(e.artifactId)
      state.turnArtifacts.set(e.artifactId, { artifactId: e.artifactId, rel: e.rel, v: e.v, kind: e.artifactKind, origin: e.origin })
      break
    case 'turn.completed': {
      for (const node of state.turnTools) {
        if (!node.result) updateToolNode(state, node.callId, (n) => ({ ...n, stopped: true }), bulk)
      }
      state.turnTools = []
      const files = mergeStats(state.turnEdits)
      if (state.turnArtifacts.size) {
        const stats = new Map(files.map((f) => [f.path.split(/[\\/]/).slice(-2).join('/'), f]))
        const generated = [...state.turnArtifacts.values()].map((g) => {
          const s = stats.get(g.rel.split('/').slice(-2).join('/'))
          return s ? { ...g, added: s.added, removed: s.removed } : g
        })
        push({ type: 'generated', key: `a${e.seq}`, files: generated })
      } else if (files.length) push({ type: 'changes', key: `c${e.seq}`, files })
      state.turnEdits = []
      state.turnArtifacts = new Map()
      state.runningTool = undefined
      push({ type: 'turn', key: `d${e.seq}`, ok: e.ok, durationMs: e.durationMs, usage: e.usage, summary: e.summary })
      break
    }
    default:
      break
  }
}

function todosEqual(a: TodoItem[], b: TodoItem[]): boolean {
  return a === b || (a.length === b.length && a.every((x, i) => x.content === b[i].content && x.status === b[i].status))
}

function pendingOf(state: FoldState): PermissionItem[] {
  const pending = [...state.perms.values()].filter((p) => !p.resolved)
  if (state.messageQuestion) pending.push(state.messageQuestion)
  return pending
}

function pendingEqual(a: PermissionItem[], b: PermissionItem[]): boolean {
  return a === b || (a.length === b.length && a.every((x, i) => permEqual(x, b[i])))
}

/** Whether `prev` is a prefix of `next` by event identity, i.e. the events only appended. */
function extendsEvents(prev: SessionEvent[], next: SessionEvent[]): boolean {
  if (next.length < prev.length) return false
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

/**
 * Shared memoized transcript projection across Transcript, Composer Dock, and Tasks tab.
 * Events only append, so each call folds just the new events onto the previous state and copies
 * only changed tool nodes and items; untouched Item and ToolNode identities are preserved for
 * React.memo instead of rebuilding the whole history on every streamed event.
 */
export function projectTranscript(events: SessionEvent[], sessionId?: string): Transcript {
  if (events.length === 0) return EMPTY_TRANSCRIPT
  const cached = byEventsRef.get(events)
  if (cached) return cached
  const sid = sessionId ?? events[0]?.sessionId
  const prev = sid ? latest.get(sid) : undefined
  let state = sid ? folds.get(sid) : undefined
  if (!state || !extendsEvents(state.events, events)) {
    state = newFold(events)
    for (const e of events) foldEvent(state, e, true)
  } else {
    for (let i = state.events.length; i < events.length; i++) foldEvent(state, events[i])
    state.events = events
  }
  const pending = pendingOf(state)
  const todos = prev && todosEqual(prev.todos, state.todos) ? prev.todos : state.todos
  const pendingList = prev && pendingEqual(prev.pending, pending) ? prev.pending : pending
  const projected: Transcript = {
    items: state.items.slice(),
    todos,
    pending: pendingList,
    runningTool: state.runningTool
  }
  byEventsRef.set(events, projected)
  if (sid) {
    folds.set(sid, state)
    latest.set(sid, projected)
  }
  return projected
}

/** Clear cached projection state when a session is deleted. */
export function evictTranscript(sessionId: string): void {
  folds.delete(sessionId)
  latest.delete(sessionId)
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}
