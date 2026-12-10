import type { AgentQuestion } from '@shared/types'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'

type Element = DefaultTreeAdapterTypes.Element
type Parent = DefaultTreeAdapterTypes.ParentNode
type Child = DefaultTreeAdapterTypes.ChildNode
type FormValue = string | string[] | number | boolean

const ignored = new Set(['script', 'style', 'template', 'iframe', 'object', 'embed', 'noscript', 'svg'])
const controls = new Set(['input', 'textarea', 'select'])
const textInputs = new Set(['text', 'search', 'number', 'range', 'password', 'tel', 'date', 'datetime-local', 'time', 'email', 'url'])
const attr = (el: Element, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value
const present = (el: Element, name: string): boolean => attr(el, name) !== undefined

function* descendants(root: Parent, skip: ReadonlySet<string> = ignored): Iterable<Child> {
  const stack = [...root.childNodes].reverse()
  while (stack.length) {
    const node = stack.pop()!
    if ('tagName' in node && skip.has(node.tagName)) continue
    yield node
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
    }
  }
}

function elements(root: Parent): Element[] {
  return [...descendants(root)].filter((node): node is Element => 'tagName' in node)
}

const ignoredLabelNodes = new Set([...ignored, ...controls])

function caption(root: Parent): string {
  return [...descendants(root, ignoredLabelNodes)]
    .map((node) => ('tagName' in node && node.tagName === 'img' ? attr(node, 'alt') ?? '' : node.nodeName === '#text' && 'value' in node ? node.value : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

function ancestor(node: Element, tag: string): Element | undefined {
  for (let p = node.parentNode; p && 'tagName' in p; p = p.parentNode) {
    if (p.tagName === tag) return p
  }
  return undefined
}

interface Choice {
  label: string
  value: string | boolean
  selected: boolean
}

interface FormField {
  question: AgentQuestion
  convert(answers: string[]): FormValue | undefined | null
}

function choiceField(question: AgentQuestion, choices: Choice[]): FormField {
  const labels = new Map<string, string | boolean>()
  const defaults: string[] = []
  for (const { label, value, selected } of choices) {
    let display = label
    for (let n = 2; labels.has(display); n++) display = `${label} (${n})`
    labels.set(display, value)
    if (selected) defaults.push(display)
  }
  return {
    question: {
      ...question,
      options: [...labels.keys()].map((label) => ({ label })),
      defaultAnswers: (question.multiSelect ? defaults : defaults.slice(0, 1))
    },
    convert(answers) {
      if (!answers.length) return question.required ? null : undefined
      if (!question.multiSelect && answers.length > 1) return null
      const custom = answers.filter((answer) => !labels.has(answer))
      if (custom.length > (question.allowOther ? 1 : 0)) return null
      const values = [...new Set(answers.map((answer) => labels.get(answer) ?? answer))]
      if (question.multiSelect) return values.map(String)
      return values[0]
    }
  }
}

function numberAttr(el: Element, name: string): number | undefined {
  const raw = attr(el, name)
  if (!raw?.trim()) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function textField(control: Element, type: string, question: AgentQuestion): FormField {
  const multiline = control.tagName === 'textarea'
  const secret = type === 'password'
  const prefill = secret ? '' : multiline
    ? [...descendants(control)].filter((n): n is DefaultTreeAdapterTypes.TextNode => n.nodeName === '#text').map((n) => n.value).join('')
    : attr(control, 'value')
  const numeric = type === 'number' || type === 'range'
  const min = numberAttr(control, 'min')
  const max = numberAttr(control, 'max')
  const minLength = numberAttr(control, 'minlength')
  const maxLength = numberAttr(control, 'maxlength')
  return {
    question: { ...question, multiline, secret, placeholder: attr(control, 'placeholder'), defaultAnswers: prefill ? [prefill] : undefined },
    convert(answers) {
      if (answers.length > 1) return null
      const value = answers[0] ?? ''
      if (!value.trim()) return question.required ? null : ''
      if ((minLength !== undefined && value.length < minLength) || (maxLength !== undefined && value.length > maxLength)) return null
      if (type === 'email' && !/^[^\s@]+@[^\s@]+$/.test(value)) return null
      if (type === 'url' && !URL.canParse(value)) return null
      if (!numeric) return value
      const n = Number(value)
      return Number.isFinite(n) && (min === undefined || n >= min) && (max === undefined || n <= max) ? n : null
    }
  }
}

export interface PiForm {
  questions: AgentQuestion[]
  submit(answers: Record<string, string[]>): Record<string, FormValue> | undefined
}

/** Extract supported question fields as inert text. Agent HTML is never mounted in the renderer. */
export function parsePiForm(html: unknown): PiForm | undefined {
  if (typeof html !== 'string' || !html.trim() || html.length > 1_048_576) return undefined
  const document = parseFragment(html)
  const root = elements(document).find((el) => el.tagName === 'form') ?? document
  const nodes = elements(root)
  const names = new Map<string, Element[]>()
  const labels = new Map(
    nodes.filter((el) => el.tagName === 'label' && present(el, 'for')).map((el) => [attr(el, 'for'), caption(el)])
  )
  const fieldLabel = (el: Element): string => {
    const wrapping = ancestor(el, 'label')
    return attr(el, 'aria-label') || labels.get(attr(el, 'id')) || (wrapping ? caption(wrapping) : '')
  }
  const hasDeck = nodes.some((el) => el.tagName === 'booldeck')
  for (const el of nodes) {
    if (hasDeck && controls.has(el.tagName) && ancestor(el, 'card')) continue
    if (!controls.has(el.tagName) && !(hasDeck && el.tagName === 'card' && ancestor(el, 'booldeck'))) continue
    if (present(el, 'disabled')) continue
    const type = attr(el, 'type')?.toLowerCase()
    if (el.tagName === 'input' && ['hidden', 'button', 'file', 'image', 'reset', 'submit'].includes(type ?? '')) continue
    const name = attr(el, 'name')
    if (!name) continue
    // Ambiguous names aren't safe React state keys and cannot be transcribed without guessing.
    if (['__proto__', 'constructor', 'prototype'].includes(name) || present(el, 'pattern') || present(el, 'form')) return undefined
    const group = names.get(name) ?? []
    group.push(el)
    names.set(name, group)
  }
  if (!names.size) return undefined
  const fields: FormField[] = []
  const firstControl = [...names.values()][0][0]
  const intro = nodes.slice(0, nodes.indexOf(firstControl))
    .filter((el) => /^(p|h[1-6]|pre)$/.test(el.tagName) && !ancestor(el, 'fieldset'))
    .map(caption)
    .filter(Boolean)
    .join('\n')

  for (const [name, group] of names) {
    const el = group[0]
    const kind = el.tagName
    const type = (attr(el, 'type') ?? 'text').toLowerCase()
    const fieldset = ancestor(el, 'fieldset')
    const legend = fieldset?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'legend')
    const preceding = nodes[nodes.indexOf(ancestor(el, 'label') ?? el) - 1]
    const precedingParagraph = preceding && (preceding.tagName === 'p' ? preceding : ancestor(preceding, 'p'))
    const priorText = precedingParagraph ? caption(precedingParagraph) : ''
    const heading = legend ? caption(legend) : priorText
    const required = group.some((item) => present(item, 'required'))
    const question: AgentQuestion = {
      id: name, question: fieldLabel(el) || heading || name, required, options: [],
      details: !fields.length && intro && intro !== heading ? intro : undefined
    }
    const deck = kind === 'card' ? ancestor(el, 'booldeck') : undefined
    if (deck && group.length === 1) {
      const title = elements(el).find((node) => /^(p|h[1-6])$/.test(node.tagName))
      fields.push(choiceField({ ...question, question: (title ? caption(title) : caption(el)) || question.question }, [
        { label: attr(el, 'yes') || attr(deck, 'yes') || 'Yes', value: true, selected: false },
        { label: attr(el, 'no') || attr(deck, 'no') || 'No', value: false, selected: false }
      ]))
    } else if (hasDeck) return undefined
    else if (kind === 'input' && (type === 'radio' || type === 'checkbox')) {
      if (group.some((item) => item.tagName !== 'input' || attr(item, 'type')?.toLowerCase() !== type)) return undefined
      const choices = group.map((item) => {
        const value = attr(item, 'value') ?? 'on'
        return { label: fieldLabel(item) || value, value, selected: present(item, 'checked') }
      })
      fields.push(choiceField({
        ...question,
        question: heading || (group.length === 1 ? question.question : name),
        multiSelect: type === 'checkbox' && group.length > 1,
        allowOther: group.length > 1 && !choices.some((item) => /^other\b/i.test(item.label))
      }, choices))
    } else if (group.length !== 1) return undefined
    else if (kind === 'select') {
      const choices = elements(el)
        .filter((item) => item.tagName === 'option' && !present(item, 'disabled'))
        .map((item) => {
          const label = caption(item)
          return { label, value: attr(item, 'value') ?? label, selected: present(item, 'selected') }
        })
      if (!choices.length) return undefined
      const multi = present(el, 'multiple')
      if (!multi && !choices.some((item) => item.selected)) choices[0].selected = true
      fields.push(choiceField({ ...question, multiSelect: multi && choices.length > 1 }, choices))
    } else if (kind === 'textarea' || textInputs.has(type)) fields.push(textField(el, type, question))
    else return undefined
  }
  return {
    questions: fields.map((field) => field.question),
    submit(answers) {
      const data: [string, FormValue][] = []
      for (const { question, convert } of fields) {
        const value = convert(Object.hasOwn(answers, question.id) ? answers[question.id] : [])
        if (value === null) return undefined
        if (value !== undefined) data.push([question.id, value])
      }
      return Object.fromEntries(data)
    }
  }
}
