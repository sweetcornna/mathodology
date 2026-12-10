import { REDACTED_ANSWER, type AgentQuestion } from '@shared/types'
import type { AcpPermissionOption } from './acp'

type Json = Record<string, unknown>
type Answers = Record<string, string[]>
type Value = string | string[] | boolean | number
type Choice = AgentQuestion['options'][number]

export interface AcpQuestionPrompt {
  questions: AgentQuestion[]
  skip: Json
  cancel: Json
  submit(raw: unknown): { result: Json; answers: Answers } | undefined
}

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function choices(items: unknown, valueKey: string, labelKey: string): Choice[] {
  return Array.isArray(items) ? items.flatMap((item): Choice[] => {
    const option = record(item)
    const value = typeof option[valueKey] === 'string' ? option[valueKey] : undefined
    if (value === undefined) return []
    return [{ label: text(option[labelKey]) ?? value, value, description: text(option.description) }]
  }) : []
}

function enumOptions(schema: Json, titled: string): Choice[] {
  if (Array.isArray(schema[titled])) return choices(schema[titled], 'const', 'title')
  return Array.isArray(schema.enum) ? schema.enum.flatMap((value): Choice[] =>
    typeof value === 'string' ? [{ label: value, value }] : []
  ) : []
}

function answered(raw: unknown, id: string): string[] {
  const all = record(raw)
  const value = Object.hasOwn(all, id) ? all[id] : undefined
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : []
}

const CREDENTIAL = /password|passphrase|api.?key|access.?token|refresh.?token|private.?key|recovery.?code|payment.?credential/i
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function convertField(schema: Json, options: Choice[], values: string[]): Value | undefined {
  if (options.length && values.some((value) => !options.some((option) => option.value === value))) return undefined
  const value = values[0]
  if (schema.type === 'array') {
    if (new Set(values).size !== values.length ||
        (typeof schema.minItems === 'number' && values.length < schema.minItems) ||
        (typeof schema.maxItems === 'number' && values.length > schema.maxItems)) return undefined
    return values
  }
  if (values.length !== 1) return undefined
  if (schema.type === 'boolean') return value === 'true' ? true : value === 'false' ? false : undefined
  if (schema.type === 'integer' || schema.type === 'number') {
    if (!NUMBER.test(value)) return undefined
    const number = Number(value)
    if (!Number.isFinite(number) ||
        (schema.type === 'integer' && !Number.isInteger(number)) ||
        (typeof schema.minimum === 'number' && number < schema.minimum) ||
        (typeof schema.maximum === 'number' && number > schema.maximum)) return undefined
    return number
  }
  const length = Array.from(value).length
  if ((typeof schema.minLength === 'number' && length < schema.minLength) ||
      (typeof schema.maxLength === 'number' && length > schema.maxLength)) return undefined
  return value
}

/** ACP v1 form elicitation. Free-text credentials use URL mode, which Studio does not advertise. */
export function acpFormQuestion(params: Json): AcpQuestionPrompt | 'decline' | undefined {
  if (params.mode !== 'form') return undefined
  const schema = record(params.requestedSchema)
  const properties = Object.entries(record(schema.properties))
  if (schema.type !== 'object' || !properties.length) return undefined
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  if ([...required].some((id) => !Object.hasOwn(record(schema.properties), id))) return undefined
  const fields: { field: Json; question: AgentQuestion }[] = []
  for (const [id, input] of properties) {
    const field = record(input)
    const type = field.type
    if (type !== 'string' && type !== 'boolean' && type !== 'array' && type !== 'number' && type !== 'integer') return undefined
    const options = type === 'boolean'
      ? [{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }]
      : type === 'array' ? enumOptions(record(field.items), 'anyOf') : enumOptions(field, 'oneOf')
    if (!options.length && (type === 'array' || field.enum != null || field.oneOf != null)) return undefined
    const title = text(field.title)
    const details = text(field.description)
    if (field.secret === true || field.writeOnly === true || field.format === 'password' ||
        (!options.length && [id, title, details, text(params.message)].some((part) => part && CREDENTIAL.test(part)))) return 'decline'
    const defaults = Array.isArray(field.default) ? field.default : [field.default]
    const defaultAnswers = defaults.every((value) => typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
      ? defaults.map(String) : []
    fields.push({
      field,
      question: {
        id,
        question: title ?? details ?? id,
        details: title && details !== title ? details : undefined,
        options,
        allowOther: options.length === 0,
        multiSelect: type === 'array',
        required: required.has(id),
        defaultAnswers: defaultAnswers.length && convertField(field, options, defaultAnswers) !== undefined ? defaultAnswers : undefined
      }
    })
  }
  return {
    questions: fields.map(({ question }) => question),
    skip: { action: 'decline' },
    cancel: { action: 'cancel' },
    submit(raw) {
      const content: [string, Value][] = []
      const answers: [string, string[]][] = []
      for (const { field, question } of fields) {
        const values = answered(raw, question.id)
        if (!values.length) {
          if (question.required) return undefined
          continue
        }
        const value = convertField(field, question.options, values)
        if (value === undefined) return undefined
        content.push([question.id, value])
        answers.push([question.id, values])
      }
      return { result: { action: 'accept', content: Object.fromEntries(content) }, answers: Object.fromEntries(answers) }
    }
  }
}

export const CANCEL_PERMISSION = { outcome: { outcome: 'cancelled' } }

function selected(optionId: string): Json {
  return { outcome: { outcome: 'selected', optionId } }
}

/** Cursor asks one or more questions with opaque option IDs. */
export function cursorUserQuestion(params: Json): AcpQuestionPrompt | undefined {
  if (!Array.isArray(params.questions) || !params.questions.length) return undefined
  const questions: AgentQuestion[] = []
  const ids = new Set<string>()
  for (const raw of params.questions) {
    const question = record(raw)
    const id = text(question.id)
    const prompt = text(question.prompt)
    const options = choices(question.options, 'id', 'label')
    if (!id || ids.has(id) || !prompt || !options.length) return undefined
    ids.add(id)
    questions.push({ id, question: prompt, options, multiSelect: question.allowMultiple === true, allowOther: false })
  }
  return {
    questions,
    skip: { outcome: { outcome: 'skipped' } },
    cancel: CANCEL_PERMISSION,
    submit(raw) {
      const answers: [string, string[]][] = []
      for (const question of questions) {
        const selected = answered(raw, question.id)
        if (!selected.length || (!question.multiSelect && selected.length !== 1) ||
            new Set(selected).size !== selected.length ||
            selected.some((id) => !question.options.some((option) => option.value === id))) return undefined
        answers.push([question.id, selected])
      }
      return {
        result: { outcome: { outcome: 'answered', answers: answers.map(([questionId, selectedOptionIds]) => ({ questionId, selectedOptionIds })) } },
        answers: Object.fromEntries(answers)
      }
    }
  }
}

/** Qwen extends request_permission with an index-keyed answers map. */
export function qwenUserQuestion(tool: Json, options: AcpPermissionOption[]): AcpQuestionPrompt | false | undefined {
  const meta = record(tool._meta)
  const title = String(meta.toolName ?? tool.name ?? tool.title ?? '').replaceAll(/[_\s-]/g, '').toLowerCase()
  if (meta.qwenInteractionKind !== 'user_question' && title !== 'askuserquestion') return undefined
  const raw = meta.qwenQuestions ?? record(tool.rawInput).questions
  const proceed = options.find((option) => option.kind === 'allow_once')
  if (!Array.isArray(raw) || !proceed) return false
  const questions = raw.flatMap((value, index): AgentQuestion[] => {
    const field = record(value)
    const question = text(field.question)
    if (!question) return []
    const options = choices(field.options, 'label', 'label').map(({ label, description }) => ({ label, description }))
    return [{
      id: String(index), question, header: text(field.header), options, multiSelect: field.multiSelect === true,
      allowOther: true, secret: field.secret === true || field.isSecret === true || undefined
    }]
  })
  if (!questions.length) return false
  return {
    questions,
    skip: CANCEL_PERMISSION,
    cancel: CANCEL_PERMISSION,
    submit(raw) {
      const wire: [string, string][] = []
      const recorded: [string, string[]][] = []
      for (const question of questions) {
        const values = answered(raw, question.id).filter((value) => value.trim())
        if (!values.length || (!question.multiSelect && values.length !== 1)) return undefined
        wire.push([question.id, values.join(', ')])
        recorded.push([question.id, question.secret ? [REDACTED_ANSWER] : values])
      }
      return { result: { ...selected(proceed.optionId), answers: Object.fromEntries(wire) }, answers: Object.fromEntries(recorded) }
    }
  }
}

/** Kimi and Hermes can offer one question through selected permission option IDs. */
export function acpLegacyChoiceQuestion(agent: string, tool: Json, content: string, options: AcpPermissionOption[]): AcpQuestionPrompt | false | undefined {
  const input = record(tool.rawInput)
  const legacyKimi = agent === 'kimi' && tool.title === 'AskUserQuestion'
    && options.some((option) => /^q0_opt_\d+$/.test(option.optionId))
  const legacyHermes = agent === 'hermes' && String(tool.toolCallId ?? '').startsWith('clarify-')
    && Array.isArray(input.choices)
  if (!legacyKimi && !legacyHermes) return undefined
  const pattern = legacyKimi ? /^q0_opt_\d+$/ : /^choice-\d+$/
  const question = legacyKimi ? content : text(input.question) ?? content
  const choices = options.flatMap((option): Choice[] => pattern.test(option.optionId) && option.name && option.kind === 'allow_once'
    ? [{ value: option.optionId, label: option.name }] : []
  )
  if (!choices.length || !question) return false
  return {
    questions: [{ id: 'q0', question, options: choices, allowOther: false }],
    skip: CANCEL_PERMISSION,
    cancel: CANCEL_PERMISSION,
    submit(raw) {
      const values = answered(raw, 'q0')
      const choice = choices.find((option) => option.value === values[0])
      if (!choice || values.length !== 1) return undefined
      return { result: selected(values[0]), answers: { q0: [values[0]] } }
    }
  }
}
