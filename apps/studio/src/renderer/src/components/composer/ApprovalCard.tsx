import { useEffect, useId, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { Check, ChevronDown, MessageCircleQuestion } from 'lucide-react'
import type { AgentQuestion } from '@shared/types'
import { isMac, mod } from '../../lib/api'
import { useT } from '../../lib/i18n'
import type { PermissionItem } from '../../lib/transcript'
import { useStudio } from '../../store'
import { Menu, MenuItem } from '../ui'

function useCardHotkeys(
  requestId: string,
  onDeny: () => void,
  onConfirm: (shiftKey: boolean) => void,
  scope?: RefObject<HTMLElement | null>
): void {
  const denyRef = useRef(onDeny)
  const confirmRef = useRef(onConfirm)
  denyRef.current = onDeny
  confirmRef.current = onConfirm

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.repeat || useStudio.getState().dialog) return
      if (scope && (!(e.target instanceof Node) || !scope.current?.contains(e.target))) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        denyRef.current()
      } else if (e.key === 'Enter' && (isMac ? e.metaKey : e.ctrlKey)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        confirmRef.current(e.shiftKey)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [requestId, scope])
}

function useActiveAgentName(): string {
  return useStudio((s) => {
    const session = s.sessions.find((x) => x.id === s.activeSessionId)
    return s.agents.find((a) => a.id === session?.agent)?.name ?? 'Agent'
  })
}

function verbFor(perm: PermissionItem, lang: 'zh' | 'en'): string {
  const n = perm.toolName.toLowerCase()
  const zh = lang === 'zh'
  if (/bash|shell|command/.test(n)) return zh ? '运行' : 'run'
  if (/write/.test(n)) return zh ? '写入' : 'write'
  if (/edit|patch/.test(n)) return zh ? '修改' : 'edit'
  if (/web|fetch/.test(n)) return zh ? '访问' : 'fetch'
  if (/read/.test(n)) return zh ? '读取' : 'read'
  return zh ? '使用' : 'use'
}

/** Approval card docked above the composer. Esc denies, ⌘↵ allows once. */
export function ApprovalCard({ perm, more }: { perm: PermissionItem; more: number }) {
  const t = useT()
  const lang = useStudio((s) => (s.settings?.locale === 'en' ? 'en' : 'zh'))
  const respond = useStudio((s) => s.respond)
  const agentName = useActiveAgentName()
  const input = (perm.input ?? {}) as Record<string, unknown>
  const detail =
    typeof input.command === 'string'
      ? input.command
      : typeof input.file_path === 'string'
        ? [input.file_path, typeof input.content === 'string' ? `\n${input.content.slice(0, 2000)}` : '', typeof input.new_string === 'string' ? `\n${input.new_string.slice(0, 2000)}` : ''].join('')
        : JSON.stringify(perm.input, null, 2)

  useCardHotkeys(
    perm.requestId,
    () => respond(perm.requestId, false),
    (shift) => respond(perm.requestId, true, shift)
  )

  return (
    <div className="relative">
      {more > 0 && <div className="absolute inset-x-3 -top-1.5 h-4 rounded-t-[12px] bg-surface shadow-[0_0_0_1px_var(--border)]" />}
      <div className="card promote relative flex max-h-[60vh] flex-col gap-3 p-3">
        <div className="text-[1rem] leading-snug">
          {t('perm.question', { agent: agentName, verb: verbFor(perm, lang) })} <span className="chip align-middle text-[0.857rem]">{perm.title || perm.toolName}</span>
          {lang === 'zh' ? '？' : '?'}
        </div>
        <pre className="selectable scroll m-0 max-h-48 rounded-[8px] bg-[var(--code-bg)] px-2.5 py-2 font-mono text-[0.786rem] leading-[1.5] whitespace-pre-wrap text-fg-2">{detail}</pre>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-[0.786rem] text-fg-3">{perm.toolName}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => respond(perm.requestId, false)}>
            {t('perm.deny')} <span className="kbd">Esc</span>
          </button>
          <div className="flex">
            <button className="btn btn-primary btn-sm rounded-r-none" autoFocus onClick={() => respond(perm.requestId, true)}>
              {t('perm.allowOnce')} <span className="text-[0.786rem] opacity-60">{mod}↵</span>
            </button>
            <Menu
              side="top"
              align="end"
              trigger={
                <button className="btn btn-primary btn-sm rounded-l-none border-l border-white/20 px-1.5" aria-label={t('common.more')}>
                  <ChevronDown size={13} />
                </button>
              }
            >
              <MenuItem onSelect={() => respond(perm.requestId, true, true)} right={<span className="text-[0.786rem] text-fg-3">{mod}⇧↵</span>}>
                {t('perm.always')}
              </MenuItem>
            </Menu>
          </div>
        </div>
      </div>
    </div>
  )
}

interface AnswerDraft {
  choices: string[]
  text: string
}

const EMPTY_ANSWER: AnswerDraft = { choices: [], text: '' }

function acceptsText(question: AgentQuestion): boolean {
  return question.options.length === 0 || question.allowOther === true
}

function initialAnswer(question: AgentQuestion): AnswerDraft {
  const defaults = question.defaultAnswers
  if (question.secret || !defaults?.length) return EMPTY_ANSWER
  const choices = question.options
    .map(({ value, label }) => value ?? label)
    .filter((value) => defaults.includes(value))
  const text = acceptsText(question) && (question.multiSelect || choices.length === 0)
    ? defaults.filter((answer) => !choices.includes(answer)).join(question.multiline ? '\n' : ', ')
    : ''
  return { choices: question.multiSelect ? choices : choices.slice(0, 1), text }
}

/** A question the agent asks, docked above the composer. */
export function QuestionCard({ perm, more }: { perm: PermissionItem; more: number }) {
  const t = useT()
  const respond = useStudio((s) => s.respond)
  const agentName = useActiveAgentName()
  const questions = perm.questions ?? []
  const sendsMessage = perm.questionTransport === 'message'
  const cardRef = useRef<HTMLElement>(null)
  const titleId = useId()
  const [drafts, setDrafts] = useState(() => new Map(questions.map((q) => [q.id, initialAnswer(q)])))
  const answered = new Map<string, string[]>()
  for (const q of questions) {
    const draft = drafts.get(q.id) ?? EMPTY_ANSWER
    const values = [...draft.choices]
    if (acceptsText(q) && draft.text.trim()) values.push(draft.text)
    if (values.length) answered.set(q.id, values)
  }
  const ready = questions.length > 0 && questions.every((q) => q.required === false || answered.has(q.id))
  const submit = (): void => {
    if (ready) respond(perm.requestId, true, false, Object.fromEntries(answered))
  }
  const dismiss = (): void => respond(perm.requestId, false)

  useCardHotkeys(perm.requestId, dismiss, submit, sendsMessage ? cardRef : undefined)

  const toggle = (q: AgentQuestion, label: string): void => {
    setDrafts((current) => {
      const draft = current.get(q.id) ?? EMPTY_ANSWER
      const selected = draft.choices.includes(label)
      const choices = q.multiSelect
        ? selected ? draft.choices.filter((choice) => choice !== label) : [...draft.choices, label]
        : selected ? [] : [label]
      return new Map(current).set(q.id, { choices, text: q.multiSelect ? draft.text : '' })
    })
  }

  const setText = (q: AgentQuestion, text: string): void => {
    setDrafts((current) => new Map(current).set(q.id, {
      choices: text && !q.multiSelect ? [] : current.get(q.id)?.choices ?? [],
      text
    }))
  }

  const submitOnEnter = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.shiftKey || (isMac ? e.metaKey : e.ctrlKey)) return
    e.preventDefault()
    submit()
  }

  return (
    <div className="relative">
      {more > 0 && <div className="absolute inset-x-3 -top-1.5 h-4 rounded-t-[12px] bg-surface shadow-[0_0_0_1px_var(--border)]" />}
      <section ref={cardRef} aria-labelledby={titleId} className="card promote relative flex max-h-[60vh] flex-col gap-3 p-3">
        <div id={titleId} className="flex items-center gap-1.5 text-[0.857rem] text-fg-3">
          <MessageCircleQuestion size={14} aria-hidden="true" />
          {t('ask.title', { agent: agentName })}
        </div>
        <div className="scroll flex min-h-0 flex-col gap-4">
          {(perm.toolName === 'elicitation/create' || perm.toolName === 'cursor/ask_question') && perm.title && (
            <div className="selectable whitespace-pre-wrap text-[0.929rem] text-fg-2 [overflow-wrap:anywhere]">{perm.title}</div>
          )}
          {questions.map((q, index) => {
            const draft = drafts.get(q.id) ?? EMPTY_ANSWER
            const inputLabel = q.options.length ? t('ask.other') : t('ask.typeAnswer')
            const inputProps = {
              'aria-label': inputLabel,
              'aria-required': q.options.length === 0 && q.required !== false,
              autoFocus: !sendsMessage && index === 0 && q.options.length === 0,
              placeholder: q.placeholder || inputLabel,
              value: draft.text,
              onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText(q, e.target.value)
            }
            return (
              <fieldset key={q.id} className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0">
                <legend className="mb-1.5 max-w-full text-[1rem] leading-snug">
                  {q.header && <span className="chip mr-1.5 align-middle text-[0.786rem]">{q.header}</span>}
                  <span className="selectable whitespace-pre-wrap [overflow-wrap:anywhere]">{q.question}</span>
                  {q.multiSelect && <span className="ml-1.5 text-[0.786rem] text-fg-3">{t('ask.multi')}</span>}
                  {q.required === false && <span className="ml-1.5 text-[0.786rem] text-fg-3">{t('ask.optional')}</span>}
                </legend>
                {q.details && <div className="selectable whitespace-pre-wrap text-[0.857rem] text-fg-3 [overflow-wrap:anywhere]">{q.details}</div>}
                {q.options.map((o, optionIndex) => {
                  const value = o.value ?? o.label
                  const on = draft.choices.includes(value)
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={on}
                      autoFocus={!sendsMessage && index === 0 && optionIndex === 0}
                      onClick={() => toggle(q, value)}
                      className={`flex items-start gap-2 rounded-[8px] border px-2.5 py-1.5 text-left ${on ? 'border-accent bg-accent-soft' : 'border-line hover:bg-surface-2'}`}
                    >
                      <span aria-hidden="true" className={`mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${q.multiSelect ? 'rounded-[3px]' : 'rounded-full'} ${on ? 'border-accent bg-accent text-accent-fg' : 'border-fg-3'}`}>
                        {on && <Check size={10} strokeWidth={3} />}
                      </span>
                      <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
                        <span className="text-[0.929rem]">{o.label}</span>
                        {o.description && <span className="text-[0.786rem] leading-snug text-fg-3">{o.description}</span>}
                      </span>
                    </button>
                  )
                })}
                {acceptsText(q) && ((sendsMessage || q.multiline) && !q.secret ? (
                  <textarea {...inputProps} rows={2} className="field field-answer-area" />
                ) : (
                  <input
                    {...inputProps}
                    className="field"
                    type={q.secret ? 'password' : 'text'}
                    autoComplete={q.secret ? 'new-password' : undefined}
                    spellCheck={q.secret ? false : undefined}
                    onKeyDown={submitOnEnter}
                  />
                ))}
              </fieldset>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" className="btn btn-ghost btn-sm mr-auto" onClick={dismiss}>
            {t(sendsMessage ? 'ask.dismiss' : 'ask.skip')} <span className="kbd">Esc</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={!ready} onClick={submit}>
            {t(sendsMessage ? 'ask.sendReply' : 'ask.submit')} <span className="text-[0.786rem] opacity-60">{mod}↵</span>
          </button>
        </div>
      </section>
    </div>
  )
}
