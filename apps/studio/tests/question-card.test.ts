import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PermissionItem } from '../src/renderer/src/lib/transcript'

vi.mock('../src/renderer/src/lib/api', () => ({ isMac: false, mod: 'Ctrl+' }))
vi.mock('../src/renderer/src/store', () => {
  const state = { agents: [], sessions: [], settings: { locale: 'en' }, respond: vi.fn() }
  return { useStudio: (select: (state: unknown) => unknown) => select(state) }
})

let QuestionCard: React.ComponentType<{ perm: PermissionItem; more: number }>

beforeAll(async () => {
  vi.stubGlobal('React', React)
  const module = await vi.importActual<{ QuestionCard: typeof QuestionCard }>('../src/renderer/src/components/composer/ApprovalCard')
  QuestionCard = module.QuestionCard
})

afterAll(() => vi.unstubAllGlobals())

function renderQuestion(patch: Partial<PermissionItem>): string {
  const perm: PermissionItem = {
    requestId: 'request-1',
    toolName: 'question',
    title: 'Test question',
    input: null,
    ...patch
  }
  return renderToStaticMarkup(React.createElement(QuestionCard, { perm, more: 0 }))
}

describe('question card fields', () => {
  it('renders a multiline chat reply without stealing focus from the composer', () => {
    const markup = renderQuestion({
      questionTransport: 'message',
      questions: [{ id: 'reply', question: 'Which dataset?', options: [] }]
    })
    expect(markup).toContain('<textarea')
    expect(markup).toContain('Which dataset?')
    expect(markup).toContain('Send chat reply')
    expect(markup).toContain('Dismiss card')
    expect(markup).not.toContain('autofocus')
    expect(markup).toContain('disabled=""')
  })

  it('preselects an option by its wire value while showing its display label', () => {
    const markup = renderQuestion({
      toolName: 'elicitation/create',
      title: 'Choose how to continue.',
      questions: [{
        id: 'dataset',
        question: 'Dataset',
        options: [{ label: 'Demographic survey', value: 'demographic' }],
        defaultAnswers: ['demographic']
      }]
    })
    expect(markup).toContain('Choose how to continue.')
    expect(markup).toContain('Demographic survey')
    expect(markup).toContain('aria-pressed="true"')
    expect(markup).not.toContain('value="demographic"')
    expect(markup).not.toContain('disabled=""')
  })

  it('never places a secret default into the input and accepts an empty optional form', () => {
    const markup = renderQuestion({
      questions: [{
        id: 'token',
        question: 'API token',
        options: [],
        secret: true,
        required: false,
        defaultAnswers: ['stored-secret-value']
      }]
    })
    expect(markup).toContain('type="password"')
    expect(markup).toContain('Optional')
    expect(markup).not.toContain('stored-secret-value')
    expect(markup).not.toContain('disabled=""')
  })
})
