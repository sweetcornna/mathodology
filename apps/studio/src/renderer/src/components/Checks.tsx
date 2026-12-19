import { useEffect, useState } from 'react'
import { Circle, CircleCheck, CircleX, FileCode, Hammer, Info, ListChecks, RotateCcw, TriangleAlert, Wand2 } from 'lucide-react'
import type { CheckIssue, CheckReport } from '@shared/types'
import { api } from '../lib/api'
import { formatIpcError } from '../lib/errors'
import { useT, type MessageKey } from '../lib/i18n'
import { useStudio } from '../store'
import { Spinner } from './ui'

type Severity = CheckIssue['severity']
type StageState = CheckReport['stages'][number]['state']

const STATE: Record<StageState, { icon: typeof CircleX; tone: string }> = {
  ok: { icon: CircleCheck, tone: 'text-success' },
  warning: { icon: TriangleAlert, tone: 'text-warning-text' },
  error: { icon: CircleX, tone: 'text-danger' },
  missing: { icon: Circle, tone: 'text-fg-4' }
}
const SEVERITY: Record<Severity, { icon: typeof CircleX; tone: string; text: string }> = {
  error: { icon: CircleX, tone: 'text-danger', text: 'text-danger-text' },
  warning: { icon: TriangleAlert, tone: 'text-warning-text', text: 'text-fg' },
  info: { icon: Info, tone: 'text-fg-3', text: 'text-fg-2' }
}
const SEVERITIES: Severity[] = ['error', 'warning', 'info']

interface ProjectCheckState {
  report: CheckReport | null
  busy: 'check' | 'compile' | null
  error: string | null
  reqGen: number
}

const EMPTY_STATE: ProjectCheckState = { report: null, busy: null, error: null, reqGen: 0 }

// Reports survive pane-tab switches for the life of the window, strictly bound per project.
const projectStates = new Map<string, ProjectCheckState>()
const stateListeners = new Set<() => void>()

function getProjectState(projectId: string | undefined): ProjectCheckState {
  return (projectId && projectStates.get(projectId)) || EMPTY_STATE
}

function patchProjectState(projectId: string, updater: (prev: ProjectCheckState) => ProjectCheckState): void {
  const prev = projectStates.get(projectId) ?? EMPTY_STATE
  projectStates.set(projectId, updater(prev))
  for (const listener of stateListeners) listener()
}

function formatCheckTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function where(issue: CheckIssue): string {
  return issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}` : ''
}

/** What to ask the agent: the errors and warnings with their locations, results kept as the truth. */
function fixRequest(t: ReturnType<typeof useT>, report: CheckReport): string {
  const lines = report.issues
    .filter((i) => i.severity !== 'info')
    .slice(0, 40)
    .map((i) => `- [${i.severity}] ${where(i) ? where(i) + ': ' : ''}${i.message}${i.hint ? ` (${i.hint})` : ''}`)
  return `${t('checks.fixIntro')}\n${lines.join('\n')}`
}

function IssueRow({ issue }: { issue: CheckIssue }) {
  const openPreview = useStudio((s) => s.openPreview)
  const { icon: Icon, tone, text } = SEVERITY[issue.severity]
  return (
    <li className="flex items-start gap-2 border-b border-line px-3 py-2 last:border-b-0">
      <Icon size={13} className={`mt-[3px] shrink-0 ${tone}`} />
      <div className="min-w-0 flex-1">
        <div className={`text-[0.857rem] leading-snug break-words ${text}`}>{issue.message}</div>
        {issue.file && (
          <button
            className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate font-mono text-[0.75rem] text-fg-3 hover:text-accent-text"
            onClick={() => openPreview(issue.file!)}
            title={where(issue)}
          >
            <FileCode size={11} className="shrink-0" /> {where(issue)}
          </button>
        )}
        {issue.hint && <div className="mt-0.5 text-[0.75rem] leading-snug text-fg-4">{issue.hint}</div>}
      </div>
    </li>
  )
}

/**
 * The workbench checks for the active project: one row per stage (brief, experiments, results,
 * figures, paper) and the findings, each linked to its file. Runs `mtd.py status` in the project.
 */
export function ChecksTab() {
  const t = useT()
  const project = useStudio((s) => s.projects.find((p) => p.id === s.activeProjectId))
  const insert = useStudio((s) => s.insertIntoComposer)
  const updateProject = useStudio((s) => s.updateProject)
  const projectId = project?.id
  const [, setRevision] = useState(0)
  const [filter, setFilter] = useState<Severity | null>(null)

  useEffect(() => {
    const onChange = (): void => setRevision((r) => r + 1)
    stateListeners.add(onChange)
    return () => {
      stateListeners.delete(onChange)
    }
  }, [])

  const run = async (targetProjectId: string, compile = false): Promise<void> => {
    const cur = getProjectState(targetProjectId)
    if (cur.busy) return
    const reqGen = cur.reqGen + 1
    patchProjectState(targetProjectId, (prev) => ({
      ...prev,
      busy: compile ? 'compile' : 'check',
      error: null,
      reqGen
    }))
    try {
      const next = await api.call('checks:run', targetProjectId, { compile })
      patchProjectState(targetProjectId, (prev) => {
        if (prev.reqGen !== reqGen) return prev
        return { ...prev, report: next, error: null, busy: null }
      })
    } catch (err) {
      const msg = formatIpcError(err)
      patchProjectState(targetProjectId, (prev) => {
        if (prev.reqGen !== reqGen) return prev
        return { ...prev, error: msg, busy: null }
      })
    }
  }

  useEffect(() => {
    setFilter(null)
    if (!projectId) return
    const cur = getProjectState(projectId)
    if (!cur.report && !cur.busy) void run(projectId)
  }, [projectId])

  if (!project || !projectId) return null
  const { report, busy, error } = getProjectState(projectId)
  const visible = report ? (filter ? report.issues.filter((i) => i.severity === filter) : report.issues) : []
  const actionable = report ? report.counts.error + report.counts.warning : 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
        <span className="text-[0.86rem] font-medium">{t('checks.title')}</span>
        {report && <span className="text-[0.75rem] text-fg-4 tabular-nums">{formatCheckTime(report.generated_at)}</span>}
        <span className="flex-1" />
        {busy ? (
          <span className="inline-flex items-center gap-1.5 text-[0.786rem] text-fg-3">
            <Spinner size={12} /> {t(busy === 'compile' ? 'checks.compiling' : 'checks.running')}
          </span>
        ) : (
          <>
            <button className="btn btn-ghost btn-sm h-7" onClick={() => void run(projectId, true)} title={t('checks.compileHint')}>
              <Hammer size={12} /> {t('checks.compile')}
            </button>
            <button className="btn btn-secondary btn-sm h-7" onClick={() => void run(projectId)}>
              {report ? <RotateCcw size={12} /> : <ListChecks size={13} />} {t(report ? 'checks.rerun' : 'checks.run')}
            </button>
          </>
        )}
      </div>
      <div className="scroll min-h-0 flex-1">
        {error ? (
          <div className="m-3 rounded-[10px] bg-danger-soft px-3 py-2.5 text-[0.857rem] whitespace-pre-wrap text-danger-text">
            {error === 'python-missing' ? t('checks.pythonMissing') : error}
            {!project.kitInstalled && (
              <div className="mt-2">
                <button
                  className="btn btn-secondary btn-sm h-7"
                  onClick={() => {
                    const target = project.id
                    void api
                      .call('projects:installKit', target)
                      .then((updated) => {
                        updateProject(updated)
                        if (useStudio.getState().activeProjectId === target) void run(target)
                      })
                      .catch((err) => {
                        useStudio.getState().showToast(formatIpcError(err), 'error')
                      })
                  }}
                >
                  {t('checks.installKit')}
                </button>
              </div>
            )}
          </div>
        ) : !report ? (
          busy ? (
            <div className="grid place-items-center py-10 text-fg-3">
              <Spinner />
            </div>
          ) : (
            <div className="px-6 py-10 text-center text-[0.893rem] leading-relaxed text-fg-3">{t('checks.empty')}</div>
          )
        ) : (
          <>
            <ol className="m-0 list-none px-3 py-3">
              {report.stages.map((stage, i) => {
                const { icon: Icon, tone } = STATE[stage.state]
                return (
                  <li key={stage.id} className="relative flex gap-2.5 pb-3 last:pb-0">
                    {i < report.stages.length - 1 && <span className="absolute top-[18px] bottom-0 left-[7px] w-px bg-line" aria-hidden />}
                    <Icon size={15} className={`relative mt-[1px] shrink-0 bg-surface ${tone}`} aria-label={t(`checks.state.${stage.state}` as MessageKey)} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[0.857rem] font-medium">{t(`checks.stage.${stage.id}` as MessageKey)}</div>
                      <div className="text-[0.786rem] leading-snug break-words text-fg-3">{stage.summary}</div>
                    </div>
                  </li>
                )
              })}
            </ol>
            <div className="flex flex-wrap items-center gap-1 border-y border-line px-3 py-2">
              {SEVERITIES.map((s) => {
                const n = report.counts[s]
                if (!n) return null
                const { icon: Icon, tone } = SEVERITY[s]
                return (
                  <button
                    key={s}
                    onClick={() => setFilter(filter === s ? null : s)}
                    aria-pressed={filter === s}
                    className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-[0.786rem] transition-colors ${filter === s ? 'bg-ink text-ink-fg' : 'bg-surface-2 text-fg-2 hover:bg-surface-3'}`}
                  >
                    <Icon size={12} className={filter === s ? '' : tone} /> {t(`checks.sev.${s}` as MessageKey)} {n}
                  </button>
                )
              })}
              {report.issues.length === 0 && <span className="text-[0.786rem] text-success">{t('checks.clean')}</span>}
              <span className="flex-1" />
              {actionable > 0 && (
                <button
                  className="btn btn-secondary btn-sm h-6"
                  onClick={() => {
                    if (useStudio.getState().activeProjectId === projectId) insert(fixRequest(t, report))
                  }}
                >
                  <Wand2 size={12} /> {t('checks.askAgent')}
                </button>
              )}
            </div>
            <ul className="m-0 list-none p-0">
              {visible.map((issue, i) => (
                <IssueRow key={`${issue.code}-${issue.file}-${issue.line}-${i}`} issue={issue} />
              ))}
            </ul>
            <p className="m-0 px-3 py-3 text-[0.75rem] leading-snug text-fg-4">{t('checks.note')}</p>
          </>
        )}
      </div>
    </div>
  )
}
