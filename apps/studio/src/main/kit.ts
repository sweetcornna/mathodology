import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ContestKind, KitInfo } from '@shared/types'

/** Skills that serve contest work; repository-maintenance skills stay out of contest projects. */
export const CONTEST_SKILLS = [
  'mathodology-whole-project',
  'mathodology-agent-pipeline',
  'mathodology-evidence-search',
  'mathodology-figure-presets',
  'mathodology-award-gates',
  'mathodology-workbench'
]

/** Where the workbench lives inside a project, and the hook definitions it ships. */
export const WORKBENCH = '.claude/skills/mathodology-workbench'
const HOOK_MARK = 'mathodology-workbench'

type HookGroup = { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }
type HookSpec = Record<string, HookGroup[]>

/**
 * The command a hook runs: the project's own copy of mtd.py, through the first Python 3.9+ on PATH
 * (stubs such as the Windows Store alias fail the probe). Without one it exits 0 and does nothing.
 */
export const HOOK_COMMAND =
  'p=; for c in python3 python py; do "$c" -c "import sys; sys.exit(sys.version_info < (3, 9))" ' +
  `>/dev/null 2>&1 && { p=$c; break; }; done; [ -z "$p" ] || exec "$p" "$CLAUDE_PROJECT_DIR"/${WORKBENCH}/scripts/mtd.py`

/**
 * Settings with the workbench hooks merged in: other settings and other hooks are kept, earlier
 * workbench hooks are replaced, so installing twice changes nothing. The same merge as `mtd.py install-hooks`.
 */
export function mergeHooks(settings: Record<string, unknown>, spec: HookSpec, command = HOOK_COMMAND): Record<string, unknown> {
  const current = (settings.hooks ?? {}) as HookSpec
  const merged: HookSpec = {}
  for (const event of [...new Set([...Object.keys(current), ...Object.keys(spec)])].sort()) {
    const groups = (current[event] ?? []).flatMap((group) => {
      const hooks = (group.hooks ?? []).filter((hook) => !hook.command?.includes(HOOK_MARK))
      return hooks.length || !group.hooks?.length ? [{ ...group, hooks }] : []
    })
    for (const group of spec[event] ?? []) {
      groups.push({ ...group, hooks: group.hooks.map((h) => ({ ...h, command: h.command.replace('{mtd}', command) })) })
    }
    if (groups.length) merged[event] = groups
  }
  return { ...settings, hooks: merged }
}

/** Merge the workbench hooks into the project's `.claude/settings.json`. Returns false when it cannot. */
export function installHooks(kitRoot: string, projectDir: string): boolean {
  const specFile = join(kitRoot, WORKBENCH, 'hooks/hooks.json')
  if (!existsSync(specFile)) return false
  const target = join(projectDir, '.claude/settings.json')
  let settings: Record<string, unknown> = {}
  if (existsSync(target)) {
    try {
      settings = JSON.parse(readFileSync(target, 'utf8'))
    } catch {
      return false // leave a settings file we cannot parse alone
    }
  }
  const spec = JSON.parse(readFileSync(specFile, 'utf8')).hooks as HookSpec
  const next = JSON.stringify(mergeHooks(settings, spec), null, 2) + '\n'
  if (existsSync(target) && readFileSync(target, 'utf8') === next) return false
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, next, 'utf8')
  return true
}

function frontmatter(text: string): Record<string, string> {
  // A checkout made on Windows may have CRLF line endings.
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const out: Record<string, string> = {}
  if (!m) return out
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z_]+):\s*(.*)$/.exec(line)
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '')
  }
  return out
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path).filter((n) => !n.startsWith('.')).sort()
  } catch {
    return []
  }
}

const kitCache = new Map<string, KitInfo>()

export function readKit(root: string, opts?: { cache?: boolean }): KitInfo {
  if (opts?.cache) {
    const hit = kitCache.get(root)
    if (hit) return hit
  }
  const skills = CONTEST_SKILLS.filter((name) => existsSync(join(root, '.claude/skills', name, 'SKILL.md'))).map(
    (name) => {
      const meta = frontmatter(readFileSync(join(root, '.claude/skills', name, 'SKILL.md'), 'utf8'))
      return { name, description: meta.description ?? '' }
    }
  )
  const roles = listDir(join(root, '.claude/agents'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const meta = frontmatter(readFileSync(join(root, '.claude/agents', f), 'utf8'))
      return { name: meta.name ?? f.replace(/\.md$/, ''), description: meta.description ?? '' }
    })
  const workflows = listDir(join(root, '.claude/workflows')).filter((f) => f.endsWith('.md'))
  const info: KitInfo = { source: root, skills, roles, workflows }
  if (opts?.cache) kitCache.set(root, info)
  return info
}

export const CONTEST_ARTIFACT_RULE =
  'Keep every source file and paper you create or edit free of self-attribution, including drafts and generated files. ' +
  'Leave your agent, model and provider, Mathodology Studio, and the workspace or project name out of comments, headers, footers, author fields and metadata used as signatures or generation labels. ' +
  'Preserve genuine authorship and research identifiers. Put any required AI-use disclosure in the location specified by the submission rules.'

const PROJECT_AGENTS_MD = `# Contest project

This folder is a mathematical-modeling contest workspace set up by Mathodology Studio.

## Source and paper attribution

${CONTEST_ARTIFACT_RULE}

## Working in this project

- Skills: \`.claude/skills/\` (Codex copy in \`.agents/skills/\`). Start with
  \`mathodology-whole-project\`; use \`mathodology-figure-presets\` before figure work,
  \`mathodology-evidence-search\` for literature and data, and
  \`mathodology-award-gates\` to review a draft. Any agent can read a skill's
  \`SKILL.md\` directly when it has no native skill loader.
- Roles for parallel or isolated work: \`.claude/agents/\` (Codex: \`.codex/agents/\`).
- Put the problem statement and data under \`problem/\`, files the user attaches
  under \`attachments/\`, code under \`code/\`, results under \`results/\`, figures
  under \`figures/\` and the paper under \`paper/\`.
- The paper template follows the contest: \`paper/main.tex\` comes from
  \`python3 ${WORKBENCH}/scripts/mtd.py init --paper-template NAME\` (cumcm, mcm,
  huawei, mathorcup, stats, apmcm, or generic), which also records the contest in
  \`.mathodology/config.json\`. When none is set yet, work out the contest from
  the problem statement and the user's words, say which you chose, and ask the
  user when it is unclear or when the workbench says its rules are unverified.
- \`mathodology-workbench\` links these: \`problem/questions.json\` lists each
  question's deliverables and metrics, experiment code writes \`results/*.json\`
  (run it with \`python3 ${WORKBENCH}/scripts/mtd.py run -- python code/<file>.py\`),
  and the paper cites values with \`\\res{file.key}\` after \`\\input{results}\`.
  Hooks check this in Claude Code; other agents run \`mtd.py check\` before
  handing over. Never edit results by hand to match the paper.
- Keep calculations reproducible from the actual inputs, state assumptions and
  report real limitations. Ask about image2 once, when figure work begins.
- Before handing over prose that readers will see (the paper, its summary, a
  memo or letter), run the \`humanizer\` skill over it (Claude Code: the
  humanizer plugin; others: \`.agents/skills/humanizer/SKILL.md\`). Keep every
  number, formula, citation, figure reference and claim exactly as it was.
`

/**
 * The workbench paper template for each contest Studio offers (`mtd.py init --paper-template`).
 * Contests without one get no paper skeleton: the agent picks one from the problem statement.
 */
export const CONTEST_TEMPLATES: Partial<Record<ContestKind, string>> = {
  MCM: 'mcm',
  ICM: 'mcm',
  CUMCM: 'cumcm',
  Huawei: 'huawei',
  MathorCup: 'mathorcup',
  Stats: 'stats',
  APMCM: 'apmcm'
}

/** What `mtd.py sync` writes for a workspace with no results yet; the template inputs it. */
export const EMPTY_RESULTS_TEX = [
  '% Generated by `mtd.py sync` from results/*.json. Do not edit; rerun the code and sync.',
  '% \\res{key} prints a value, \\resci{key} its interval and \\resunit{key} its unit.',
  '\\makeatletter',
  '\\providecommand\\mtd@get[2]{\\@ifundefined{mtdres@#1#2}{\\textbf{??\\detokenize{#1}??}\\PackageWarning{mathodology}{Unknown result \\detokenize{#1}}}{\\@nameuse{mtdres@#1#2}}}',
  '\\providecommand\\res[1]{\\mtd@get{#1}{}}',
  '\\providecommand\\resci[1]{\\mtd@get{#1}{@ci}}',
  '\\providecommand\\resunit[1]{\\mtd@get{#1}{@unit}}',
  '\\makeatother',
  ''
].join('\n')

/**
 * Give a contest project its paper template and record the contest for `mtd.py check`, as
 * `mtd.py init --paper-template NAME` does. An existing paper/main.tex or contest setting wins.
 */
export function installContestPaper(kitRoot: string, projectDir: string, contest: ContestKind | undefined): string[] {
  const name = contest ? CONTEST_TEMPLATES[contest] : undefined
  if (!name) return []
  const source = join(kitRoot, WORKBENCH, 'templates/paper/contests', name, 'main.tex')
  if (!existsSync(source)) return []
  const done: string[] = []
  const paper = join(projectDir, 'paper')
  mkdirSync(paper, { recursive: true })
  if (!existsSync(join(paper, 'main.tex'))) {
    cpSync(source, join(paper, 'main.tex'))
    done.push(`paper/main.tex (${name})`)
  }
  if (!existsSync(join(paper, 'results.tex'))) {
    writeFileSync(join(paper, 'results.tex'), EMPTY_RESULTS_TEX, 'utf8')
    done.push('paper/results.tex')
  }
  const configPath = join(projectDir, '.mathodology/config.json')
  let config: Record<string, unknown> = {}
  try {
    const saved = JSON.parse(readFileSync(configPath, 'utf8'))
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) config = saved
    else return done
  } catch {
    // A file that exists but cannot be read or parsed is the user's; leave it alone.
    if (existsSync(configPath)) return done
  }
  if (config.contest) return done
  mkdirSync(join(projectDir, '.mathodology'), { recursive: true })
  writeFileSync(configPath, JSON.stringify({ ...config, contest: name }, null, 2) + '\n', 'utf8')
  done.push(`.mathodology/config.json: contest = ${name}`)
  return done
}

export interface KitInstallResult {
  installed: string[]
  skipped: string[]
}

/**
 * Copy the contest kit into a project without overwriting anything the project already has.
 * Mathodology entries that already exist are left alone; the caller can offer an update separately.
 */
export function installKit(kitRoot: string, projectDir: string, contest?: ContestKind): KitInstallResult {
  const installed: string[] = []
  const skipped: string[] = []

  const copy = (from: string, to: string): void => {
    const rel = to.slice(projectDir.length + 1)
    if (!existsSync(from)) return
    if (existsSync(to)) {
      skipped.push(rel)
      return
    }
    cpSync(from, to, { recursive: true, filter: (src) => !/(__pycache__|\.pyc$|\.DS_Store$)/.test(src) })
    installed.push(rel)
  }
  const write = (rel: string, content: string): void => {
    const to = join(projectDir, rel)
    if (existsSync(to)) {
      skipped.push(rel)
      return
    }
    mkdirSync(join(to, '..'), { recursive: true })
    writeFileSync(to, content, 'utf8')
    installed.push(rel)
  }

  for (const name of CONTEST_SKILLS) {
    copy(join(kitRoot, '.claude/skills', name), join(projectDir, '.claude/skills', name))
    copy(join(kitRoot, '.claude/skills', name), join(projectDir, '.agents/skills', name))
  }
  for (const f of listDir(join(kitRoot, '.claude/agents')).filter((f) => f.endsWith('.md'))) {
    copy(join(kitRoot, '.claude/agents', f), join(projectDir, '.claude/agents', f))
  }
  for (const f of listDir(join(kitRoot, '.codex/agents')).filter((f) => f.endsWith('.toml'))) {
    copy(join(kitRoot, '.codex/agents', f), join(projectDir, '.codex/agents', f))
  }
  for (const f of listDir(join(kitRoot, '.claude/workflows'))) {
    copy(join(kitRoot, '.claude/workflows', f), join(projectDir, '.claude/workflows', f))
  }

  if (installHooks(kitRoot, projectDir)) installed.push('.claude/settings.json (workbench hooks)')

  write('AGENTS.md', PROJECT_AGENTS_MD)
  write('CLAUDE.md', '@AGENTS.md\n')
  write('GEMINI.md', '@AGENTS.md\n')
  for (const dir of ['problem', 'attachments', 'code', 'results', 'figures', 'paper']) {
    mkdirSync(join(projectDir, dir), { recursive: true })
  }
  installed.push(...installContestPaper(kitRoot, projectDir, contest))

  return { installed, skipped }
}
