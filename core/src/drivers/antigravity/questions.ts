import type { Question } from "@comet/protocol"
import type { ElicitationRequest, ElicitationResponse, ElicitationValue } from "./protocol"

/** A form's questions, and what the user's answers to them, by question, send back. */
export interface FormQuestions {
  readonly questions: readonly Question[]
  respond(answers: Readonly<Record<string, string>>): ElicitationResponse
}

/** How agy names a question's field, by its number. */
const QUESTION_ID = /^q(\d+)$/
/** What agy names the text field that takes a question's typed answer: the question's field, then this. */
const OTHER_SUFFIX = "_other"
const CANCELLED: ElicitationResponse = { action: "cancel" }

/** One of agy's questions: its field, its choices by label, and the field that takes typed text, if it has one. */
interface Field {
  readonly id: string
  readonly number: number
  readonly question: Question
  readonly values: ReadonlyMap<string, string>
  readonly other?: string
}

type Property = { readonly type?: unknown; readonly title?: unknown; readonly description?: unknown; readonly enum?: unknown; readonly oneOf?: unknown; readonly anyOf?: unknown; readonly items?: unknown }

/**
 * The questions of a form agy's `ask_question` sends, after T3 Code. Each question is a choice `qN`, of one
 * value or of several, with the question in its title. An optional "Other" text field `qN_other` takes a
 * typed answer. agy lists the keys in text order (q1, q10, q2), so they are sorted by number. A form of any
 * other shape is undefined.
 */
export function readForm(request: ElicitationRequest): FormQuestions | undefined {
  const schema = request.requestedSchema
  const properties = schema?.properties
  if (request.mode !== "form" || !properties || typeof properties !== "object") return undefined
  const ids = Object.keys(properties)
  const fields: Field[] = []
  for (const id of ids) {
    if (id.endsWith(OTHER_SUFFIX) && ids.includes(id.slice(0, -OTHER_SUFFIX.length))) continue
    const number = QUESTION_ID.exec(id)?.[1]
    const field = number === undefined ? undefined : choiceField(id, Number(number), properties[id] as Property, request.message)
    if (!field) return undefined
    const other = `${id}${OTHER_SUFFIX}`
    fields.push(isText(properties[other]) ? { ...field, other } : field)
  }
  if (!fields.length) return undefined
  fields.sort((a, b) => a.number - b.number)
  const asked = distinct(fields.map((field, index) => ({ ...field, question: { ...field.question, header: field.question.header || `Question ${index + 1}` } })))
  const required = new Set(schema?.required ?? [])
  return { questions: asked.map((field) => field.question), respond: (answers) => respond(asked, required, answers) }
}

/** A question's field as a choice: one value from `enum` or `oneOf`, or several from its items'. Its header is left empty unless it has a description. */
function choiceField(id: string, number: number, property: Property | undefined, message: string): Omit<Field, "other"> | undefined {
  if (!property || typeof property !== "object") return undefined
  const multiSelect = property.type === "array"
  const choices = multiSelect ? choicesOf(property.items as Property | undefined) : property.type === "string" ? choicesOf(property) : undefined
  if (!choices?.length) return undefined
  const labels = new Set(choices.map((choice) => choice.label))
  if (labels.size !== choices.length) return undefined
  const title = text(property.title)
  const description = text(property.description)
  const question = description ?? title ?? message.trim()
  return {
    id,
    number,
    question: { header: description && title ? title : "", question, options: choices.map(({ label, description }) => ({ label, ...(description ? { description } : {}) })), multiSelect },
    values: new Map(choices.map((choice) => [choice.label, choice.value])),
  }
}

/** The choices a string schema lists: plain values in `enum`, or titled values in `oneOf` or `anyOf`. */
function choicesOf(property: Property | undefined): { label: string; value: string; description?: string }[] | undefined {
  if (!property || typeof property !== "object") return undefined
  if (Array.isArray(property.enum)) return property.enum.every((value) => typeof value === "string") ? (property.enum as string[]).map((value) => ({ label: value, value })) : undefined
  const titled = property.oneOf ?? property.anyOf
  if (!Array.isArray(titled)) return undefined
  const choices = titled.map((entry: { const?: unknown; title?: unknown; description?: unknown }) => {
    if (typeof entry?.const !== "string") return undefined
    const description = text(entry.description)
    return { label: text(entry.title) ?? entry.const, value: entry.const, ...(description ? { description } : {}) }
  })
  return choices.every((choice) => choice !== undefined) ? choices : undefined
}

/** Comet keeps the answers by question, so a question that reads like an earlier one gets its place added. */
function distinct(fields: Field[]): Field[] {
  const seen = new Set<string>()
  return fields.map((field, index) => {
    const question = seen.has(field.question.question) ? `${field.question.question} (${index + 1})` : field.question.question
    seen.add(question)
    return { ...field, question: { ...field.question, question } }
  })
}

/**
 * The form's fields from the answers, by question. An answer that names choices sends their values. Any other
 * answer is typed text, which the question's Other field takes. A required question without an answer it can
 * send cancels the form.
 */
function respond(fields: readonly Field[], required: ReadonlySet<string>, answers: Readonly<Record<string, string>>): ElicitationResponse {
  const content: Record<string, ElicitationValue> = {}
  for (const field of fields) {
    const answer = answers[field.question.question]?.trim()
    const picked = answer ? labelsIn(answer, field) : undefined
    if (picked) content[field.id] = field.question.multiSelect ? picked.map((label) => field.values.get(label)!) : field.values.get(picked[0]!)!
    else if (answer && field.other) content[field.other] = answer
    else if (required.has(field.id)) return CANCELLED
  }
  return { action: "accept", content }
}

/**
 * The choices an answer names. The app joins a multi-select's picked labels with a comma and a space, so
 * a label may hold that too. Undefined means the answer is typed text.
 */
function labelsIn(answer: string, field: Field): string[] | undefined {
  if (field.values.has(answer)) return [answer]
  if (!field.question.multiSelect) return undefined
  for (const label of field.values.keys()) {
    if (!answer.startsWith(`${label}, `)) continue
    const rest = labelsIn(answer.slice(label.length + 2), field)
    if (rest) return [label, ...rest]
  }
  return undefined
}

function isText(property: unknown): boolean {
  return !!property && typeof property === "object" && (property as Property).type === "string" && !("enum" in property) && !("oneOf" in property)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}
