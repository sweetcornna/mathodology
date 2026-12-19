import { accessSync, constants, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { parseEnv } from '@shared/args'
import { agentSpec } from '@shared/agents'
import type { AgentAccount, AgentId, AgentInfo, AgentSettings, ModelInfo, Settings } from '@shared/types'
import { readJson, writeAtomic } from '../store'
import type { AgentAdapter } from './base'
import { execCli } from './launch'

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeout = 8000): Promise<string> {
  return new Promise((resolve) => {
    execCli(cmd, args, { env, timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      resolve(err && !stdout ? '' : `${stdout}${stderr}`.trim())
    })
  })
}

const EXTRA_DIRS = [
  ...['.local/bin', '.claude/local', '.npm-global/bin', '.bun/bin', '.volta/bin', '.cargo/bin'].map((d) => join(homedir(), d)),
  ...(process.platform === 'win32'
    ? [process.env.APPDATA && join(process.env.APPDATA, 'npm'), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'pnpm')]
    : ['/opt/homebrew/bin', '/usr/local/bin'])
].filter((d): d is string => !!d)

/** Windows spells it `Path`, and a copy of the environment no longer ignores case. */
export function envKey(env: NodeJS.ProcessEnv, name: string): string {
  return Object.keys(env).find((k) => k.toUpperCase() === name) ?? name
}

let cachedEnv: Promise<NodeJS.ProcessEnv> | undefined

/** The AppImage launcher points these at its own folder; agents and their tools must not load from it. */
export function withoutAppImage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const appDir = env.APPDIR
  if (!env.APPIMAGE || !appDir) return env
  const out = { ...env }
  for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    const kept = (out[key] ?? '').split(':').filter((p) => p && !p.startsWith(appDir))
    if (kept.length) out[key] = kept.join(':')
    else delete out[key]
  }
  return out
}

/**
 * GUI apps on macOS and some Linux desktops start with a minimal PATH. Ask the user's login shell
 * for its environment once, then add common install locations so agent CLIs, node, python and uvx
 * resolve. Windows apps inherit the full user PATH.
 */
export function agentEnv(): Promise<NodeJS.ProcessEnv> {
  return cachedEnv ??= loginEnvironment().catch((error) => {
    cachedEnv = undefined
    throw error
  })
}

async function loginEnvironment(): Promise<NodeJS.ProcessEnv> {
  const base = withoutAppImage(process.env)
  const env: NodeJS.ProcessEnv = { ...base }
  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
    const marker = '__MATHODOLOGY_ENV__'
    const out = await run(shell, ['-ilc', `printf '${marker}'; env; printf '${marker}'`], base, 6000)
    const body = out.split(marker)[1]
    if (body) {
      for (const line of body.split('\n')) {
        const i = line.indexOf('=')
        if (i > 0) {
          const key = line.slice(0, i)
          if (/^[A-Z_][A-Z0-9_]*$/i.test(key)) env[key] = line.slice(i + 1)
        }
      }
    }
  }
  const key = envKey(env, 'PATH')
  const parts = (env[key] ?? '').split(delimiter).filter(Boolean)
  for (const d of EXTRA_DIRS) if (!parts.includes(d) && existsSync(d)) parts.push(d)
  env[key] = parts.join(delimiter)
  // Electron-specific variables must not leak into node-based CLIs.
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  return env
}

interface PathIndexCache {
  key: string
  at: number
  index: Map<string, string>
}

const PATH_INDEX_TTL_MS = 5000
let pathIndexCache: PathIndexCache | undefined

function cleanPathEntry(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim()
  return platform === 'win32' ? trimmed.replace(/^"+|"+$/g, '').trim() : trimmed
}

/**
 * Build a lookup map from command name (lowercased on Windows) to its first executable path on PATH.
 * Doing one `readdirSync` per PATH directory instead of per-command×per-extension stat probes avoids
 * thousands of synchronous filesystem calls during startup detection.
 */
function buildPathIndex(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Map<string, string> {
  const pathVal = env[envKey(env, 'PATH')] ?? ''
  const pathextVal = platform === 'win32' ? (env[envKey(env, 'PATHEXT')] || '.COM;.EXE;.BAT;.CMD') : ''
  const cacheKey = `${platform}\0${pathVal}\0${pathextVal}`
  const now = Date.now()
  if (pathIndexCache && pathIndexCache.key === cacheKey && now - pathIndexCache.at < PATH_INDEX_TTL_MS) {
    return pathIndexCache.index
  }
  const index = new Map<string, string>()
  const sep = platform === 'win32' ? ';' : delimiter
  const seenDirs = new Set<string>()
  const exts =
    platform === 'win32'
      ? pathextVal.split(';').map((e) => e.trim().toLowerCase()).filter((e) => /^\.(com|exe|bat|cmd)$/.test(e))
      : ['']

  for (const rawDir of pathVal.split(sep)) {
    const dir = cleanPathEntry(rawDir, platform)
    if (!dir) continue
    const dirKey = platform === 'win32' ? dir.toLowerCase() : dir
    if (seenDirs.has(dirKey)) continue
    seenDirs.add(dirKey)
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    if (platform === 'win32') {
      const byLower = new Map<string, string>()
      for (const entry of entries) byLower.set(entry.toLowerCase(), entry)
      for (const ext of exts) {
        for (const [lower, actual] of byLower) {
          if (!lower.endsWith(ext)) continue
          const stem = lower.slice(0, -ext.length)
          if (!stem) continue
          const full = join(dir, actual)
          if (!index.has(stem)) index.set(stem, full)
          if (!index.has(lower)) index.set(lower, full)
        }
      }
    } else {
      for (const entry of entries) {
        if (index.has(entry)) continue
        const full = join(dir, entry)
        try {
          accessSync(full, constants.X_OK)
          if (statSync(full).isFile()) index.set(entry, full)
        } catch {
          // keep looking
        }
      }
    }
  }
  pathIndexCache = { key: cacheKey, at: now, index }
  return index
}

/**
 * The first `name` on PATH. On Windows that is `name.exe`, `.cmd` and so on in PATHEXT order; npm
 * also puts an extensionless shell script there, which Windows cannot run.
 */
export function whichSync(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!name) return undefined
  // Direct paths (e.g. C:\tool\foo.exe or /usr/bin/foo) resolve directly without scanning PATH.
  if (name.includes('/') || name.includes('\\')) {
    try {
      if (platform !== 'win32') accessSync(name, constants.X_OK)
      return statSync(name).isFile() ? name : undefined
    } catch {
      return undefined
    }
  }
  const index = buildPathIndex(env, platform)
  const hit = index.get(platform === 'win32' ? name.toLowerCase() : name)
  if (!hit) return undefined
  try {
    if (platform !== 'win32') accessSync(hit, constants.X_OK)
    if (statSync(hit).isFile()) return hit
  } catch {
    // Stale entry in the short-lived index; invalidate and return undefined.
    pathIndexCache = undefined
  }
  return undefined
}

const BLANK: AgentSettings = { binaryPath: '', defaultModel: '', extraArgs: '', env: '' }

/** An agent's settings, with defaults for one the user never changed. */
export function agentSettings(settings: Settings, id: AgentId): AgentSettings {
  return { ...BLANK, ...settings.agents[id] }
}

/**
 * The environment a CLI runs with: the login shell's, plus what the user set for this agent.
 * `KEY=` with nothing after it removes KEY, e.g. a gateway token meant for another agent.
 */
export function envFor(env: NodeJS.ProcessEnv, settings: AgentSettings): NodeJS.ProcessEnv {
  const extra = Object.entries(parseEnv(settings.env))
  if (!extra.length) return env
  const out = { ...env }
  for (const [key, value] of extra) {
    if (value) out[key] = value
    else delete out[key]
  }
  return out
}

export function resolveBinary(adapter: AgentAdapter, settings: Settings, env: NodeJS.ProcessEnv): string | undefined {
  const override = agentSettings(settings, adapter.id).binaryPath.trim()
  if (override) return existsSync(override) ? override : undefined
  for (const name of adapter.binaryNames) {
    const found = whichSync(name, env)
    if (found) return found
  }
  return undefined
}

interface CachedAgentEntry {
  sig: string
  version?: string
  models?: ModelInfo[]
  account?: AgentAccount
  available: boolean
  note?: string
}

interface AgentCacheFile {
  version: 1
  entries: Partial<Record<AgentId, CachedAgentEntry>>
}

function binarySignature(path: string, own: AgentSettings): string | null {
  try {
    const st = statSync(path)
    if (!st.isFile()) return null
    return `${path}|${st.size}|${Math.trunc(st.mtimeMs)}|${own.extraArgs}|${own.env}`
  } catch {
    return null
  }
}

export async function detectAgents(
  adapters: Record<AgentId, AgentAdapter>,
  settings: Settings,
  opts?: { cacheFile?: string; skipCache?: boolean }
): Promise<AgentInfo[]> {
  const shellEnv = await agentEnv()
  const cacheFile = opts?.cacheFile
  const cache: AgentCacheFile = cacheFile && !opts?.skipCache
    ? readJson<AgentCacheFile>(cacheFile, { version: 1, entries: {} })
    : { version: 1, entries: {} }
  const nextEntries: Partial<Record<AgentId, CachedAgentEntry>> = {}
  let cacheDirty = false

  const results = await Promise.all(
    Object.values(adapters).map(async (a): Promise<AgentInfo> => {
      const own = agentSettings(settings, a.id)
      const env = envFor(shellEnv, own)
      const path = resolveBinary(a, settings, env)
      const base = {
        id: a.id,
        name: a.name,
        models: a.models,
        supportsApproval: a.supportsApproval,
        supportsResume: a.supportsResume,
        route: a.route,
        supersededBy: agentSpec(a.id)?.supersededBy
      }
      if (!path) return { ...base, available: false, note: 'not-found' }
      const sig = binarySignature(path, own)
      const hit = !opts?.skipCache && sig ? cache.entries?.[a.id] : undefined
      const hitComplete = Boolean(hit && hit.sig === sig && hit.available && (!a.inspect || (hit.models && hit.models.length > 1)))
      if (hit && hitComplete) {
        nextEntries[a.id] = hit
        return {
          ...base,
          models: hit.models && hit.models.length > 1 ? hit.models : a.models,
          account: hit.account,
          path,
          version: hit.version,
          available: hit.available,
          note: hit.note
        }
      }
      const [out, found] = await Promise.all([
        a.versionArgs.length ? run(path, a.versionArgs, env) : Promise.resolve(''),
        a.inspect ? a.inspect(path, env).catch(() => ({ models: [] })) : Promise.resolve({ models: [] })
      ])
      const version = /\d+\.\d+\.\d+[\w.-]*/.exec(out)?.[0]
      const available = Boolean(version) || !a.versionArgs.length
      const inspected = !a.inspect || found.models.length > 1
      const models = found.models.length > 1 ? found.models : a.models
      const account = 'account' in found ? found.account : undefined
      const note = available ? undefined : 'no-version'
      // Only persist complete inspections; failed or empty inspections retry on the next launch.
      if (sig && available && inspected) {
        nextEntries[a.id] = { sig, version, models, account, available, note }
        cacheDirty = true
      }
      return {
        ...base,
        models,
        account,
        path,
        version,
        available,
        note
      }
    })
  )

  if (cacheFile && (cacheDirty || opts?.skipCache)) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true })
      writeAtomic(cacheFile, JSON.stringify({ version: 1, entries: nextEntries }))
    } catch {
      // Cache write failure is non-fatal.
    }
  }
  return results
}


export class AgentDetection {
  private generation = 0
  private pending?: { promise: Promise<AgentInfo[]>; settled: boolean }

  constructor(
    private readonly adapters: Record<AgentId, AgentAdapter>,
    private readonly settings: () => Settings,
    private readonly cacheFile?: string
  ) {}

  invalidate(): void {
    this.generation++
    this.pending = undefined
    pathIndexCache = undefined
  }

  get(refresh = false): Promise<AgentInfo[]> {
    if (this.pending && (!refresh || !this.pending.settled)) return this.pending.promise
    if (refresh) pathIndexCache = undefined
    const generation = this.generation
    const promise = detectAgents(this.adapters, structuredClone(this.settings()), {
      cacheFile: this.cacheFile,
      skipCache: refresh
    }).then(
      (agents) => this.generation === generation ? agents : this.get(),
      (error) => {
        if (this.generation !== generation) return this.get()
        throw error
      }
    )
    const entry = { promise, settled: false }
    this.pending = entry
    void promise.then(
      () => { if (this.pending === entry) entry.settled = true },
      () => { if (this.pending === entry) this.pending = undefined }
    )
    return promise
  }
}
