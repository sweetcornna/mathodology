import type {
  AgentInfo,
  AppInfo,
  Artifact,
  CheckReport,
  Connector,
  ConnectorCheck,
  CreateProjectInput,
  CreateSessionInput,
  FileEntry,
  FilePreview,
  PermissionMode,
  FindingStatus,
  LitCitation,
  LitGraph,
  LitResult,
  RefEntryCheck,
  RefReport,
  Project,
  Review,
  SendMessageInput,
  Session,
  SessionEvent,
  SessionPatch,
  Settings
} from './types'

/** Request/response calls the renderer can make. Each key is also the IPC channel name. */
export interface StudioCalls {
  'app:info': () => AppInfo
  'settings:get': () => Settings
  'settings:set': (patch: Partial<Settings>) => Settings
  'agents:detect': (refresh?: boolean) => AgentInfo[]
  'projects:list': () => Project[]
  'projects:create': (input: CreateProjectInput) => Project
  'projects:installKit': (projectId: string) => Project
  'projects:remove': (projectId: string) => void
  'sessions:list': () => Session[]
  'sessions:create': (input: CreateSessionInput) => Session
  'sessions:update': (
    sessionId: string,
    patch: SessionPatch
  ) => Session
  'sessions:delete': (sessionId: string) => void
  'sessions:events': (sessionId: string) => SessionEvent[]
  'sessions:send': (input: SendMessageInput) => void
  'sessions:interrupt': (sessionId: string) => void
  'sessions:respondPermission': (
    sessionId: string,
    requestId: string,
    allow: boolean,
    always?: boolean,
    answers?: Record<string, string[]>
  ) => void
  'files:list': (projectId: string, rel?: string) => FileEntry[]
  'files:preview': (projectId: string, rel: string) => FilePreview
  /** The project's outputs with their version history; also records edits made outside Studio. */
  'artifacts:list': (projectId: string) => Artifact[]
  'artifacts:read': (projectId: string, artifactId: string, v: number) => FilePreview
  /** Write an earlier version back to disk as the newest version. */
  'artifacts:restore': (projectId: string, artifactId: string, v: number) => Artifact | null
  /** Start a queued item only in its owning session. A failed admission leaves it queued. */
  'sessions:sendQueued': (sessionId: string, itemId: string) => void
  'sessions:dequeue': (sessionId: string, queuedId: string) => Session | undefined
  /** Start the connector's server and list its tools. */
  'connectors:check': (connector: Connector) => ConnectorCheck
  /** Papers for a query through the search connector; `category` narrows the source (e.g. `paper.math`). */
  'lit:search': (query: string, category?: string) => LitResult[]
  /** Fetch a BibTeX entry for the paper and add it to the project's bibliography unless it is there. */
  /**
   * Ask the DOI system about the paper, then add a BibTeX entry to the project's bibliography unless
   * it is there; a DOI that does not exist or names another paper is refused.
   */
  'lit:cite': (projectId: string, paper: LitResult) => LitCitation
  /** The paper's references and citing works through the search connector's citation graph. */
  'lit:graph': (paper: LitResult) => LitGraph
  /** The peer-reviewed version of a preprint, when a registry links one or a title matches closely. */
  'lit:published': (paper: LitResult) => LitResult | null
  /** Check a bibliography (default: the first .bib in `paper/`) against the DOI registries; progress arrives as `refs:progress`. */
  'refs:check': (projectId: string, file?: string) => RefReport
  /** Write a DOI into an entry that has none and check the entry again. */
  'refs:setDoi': (projectId: string, file: string, key: string, doi: string) => RefEntryCheck
  /** Run the workbench checks on the project; `compile` also builds the LaTeX paper. */
  'checks:run': (projectId: string, options?: { compile?: boolean }) => CheckReport
  'reviews:list': (sessionId: string) => Review[]
  /** Start a read-only review of the session with its own agent; progress arrives as `review:changed`. */
  'reviews:start': (sessionId: string) => Review
  'reviews:cancel': (reviewId: string) => void
  'reviews:setStatus': (sessionId: string, reviewId: string, findingId: string, status: FindingStatus) => Review | undefined
  'shell:openPath': (path: string) => void
  'shell:openExternal': (url: string) => void
  'dialog:pickFolder': (title?: string) => string | null
  'dialog:pickFiles': () => string[]
}

/** Push messages from main to renderer. */
export interface StudioPushes {
  'session:event': SessionEvent
  'session:changed': Session
  'agents:changed': null
  'files:changed': { projectId: string }
  'artifacts:changed': { projectId: string }
  'refs:progress': { projectId: string; done: number; total: number }
  'review:changed': Review
  'menu:command': MenuCommand
}

export type MenuCommand =
  | 'new-session'
  | 'new-project'
  | 'open-settings'
  | 'toggle-sidebar'
  | 'toggle-pane'
  | 'command-palette'

type Async<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never

export type StudioApi = {
  call<K extends keyof StudioCalls>(channel: K, ...args: Parameters<StudioCalls[K]>): ReturnType<Async<StudioCalls[K]>>
  on<K extends keyof StudioPushes>(channel: K, listener: (payload: StudioPushes[K]) => void): () => void
  platform: string
  /** Absolute path of a dropped file (Electron removed File.path). */
  pathForFile(file: File): string
}

export const PERMISSION_MODES: PermissionMode[] = ['ask', 'acceptEdits', 'plan', 'bypass']
export { AGENT_IDS } from './agents'

export const STUDIO_PUSH_CHANNELS = {
  'session:event': true,
  'session:changed': true,
  'agents:changed': true,
  'files:changed': true,
  'artifacts:changed': true,
  'refs:progress': true,
  'review:changed': true,
  'menu:command': true
} satisfies Record<keyof StudioPushes, true>
