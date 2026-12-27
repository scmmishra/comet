import type { VisualPart } from "@comet/protocol"
import { isRecord, trimString } from "../platform/text"

export interface Component { readonly description: string; readonly props: Readonly<Record<string, unknown>>; readonly required: readonly string[]; draw(props: Record<string, unknown>): VisualPart }

const CHART_FORMS = ["bar", "line"] as const
// A handoff cuts a longer one, and its values come last (`VISUAL_CHARS` in `engine/handoff.ts`).
const CHART_CHARS = 8_000
const fail = (message: string): never => { throw new Error(message) }
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const text = (v: unknown, what: string) => trimString(v) ?? fail(`${what} is text that is not empty.`)
export const list = (v: unknown, what: string, empty?: string): unknown[] => (!Array.isArray(v) ? fail(`${what} is a list.`) : empty && !v.length ? fail(empty) : v)
export const record = (v: unknown, what: string): Record<string, unknown> => (isRecord(v) ? v : fail(`${what} is an object.`))
const str = (description?: string) => ({ type: "string", ...(description ? { description } : {}) })
const arr = (items: unknown, extra?: Record<string, unknown>) => ({ type: "array", ...extra, items })
const tableCell = (cell: string) => cell.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ")
const quoted = (label: string) => `"${label.replace(/"/g, "'").replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s*\n\s*/g, " ")}"`
const mermaid = (src: string) => { const f = "`".repeat(Math.max(2, ...(src.match(/`+/g) ?? []).map((r) => r.length)) + 1); return `${f}mermaid\n${src}\n${f}` }

export const CATALOG: Readonly<Record<string, Component>> = {
  table: {
    description: "Rows of data under named columns. Every row has one cell for each column. A column of numbers lines up on the right. A text cell takes inline Markdown, such as `code` or a link.",
    props: { columns: arr(str(), { minItems: 1 }), rows: arr(arr({ type: ["string", "number", "null"] })) }, required: ["columns", "rows"],
    draw(props) {
      const columns = list(props.columns, "A table's `columns`", "A table needs at least one column.").map((c, i) => text(c, `Column ${i + 1}`))
      const rows = list(props.rows, "A table's `rows`").map((row, i) => {
        const cells = list(row, `Row ${i + 1}`)
        if (cells.length !== columns.length) fail(`Row ${i + 1} has ${cells.length} cells for ${columns.length} columns. Give one cell for each column, or null for an empty one.`)
        return cells.map((c) => (c === null || typeof c === "string" || isNumber(c) ? c : fail(`Row ${i + 1}'s cells are text, numbers or null.`)))
      })
      const numeric = columns.map((_, at) => rows.some((r) => typeof r[at] === "number") && rows.every((r) => typeof r[at] !== "string"))
      const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`
      return { type: "markdown", text: [line(columns.map(tableCell)), line(numeric.map((r) => (r ? "--:" : ":--"))), ...rows.map((r) => line(r.map((c) => (c === null ? "" : tableCell(String(c))))))].join("\n") }
    },
  },
  chart: {
    description: "Amounts across labels. `bar` compares amounts. `line` shows change along ordered labels, such as days. Every series has one value for each label. All series share one axis, so measures on different scales go in separate charts. At most 400 labels and values together, and 8000 characters as Mermaid source, so keep labels short.",
    props: {
      form: { type: "string", enum: CHART_FORMS }, labels: arr(str(), { minItems: 1, description: "The categories or points along the chart, in order." }),
      series: arr({ type: "object", properties: { name: str(), values: arr({ type: "number" }) }, required: ["name", "values"], additionalProperties: false }, { minItems: 1 }),
      unit: str("What the values measure, such as `ms` or `Replies`. It names the value axis."),
    },
    required: ["form", "labels", "series"],
    draw(props) {
      const form = CHART_FORMS.find((k) => k === props.form) ?? fail(`A chart's \`form\` is one of: ${CHART_FORMS.join(", ")}.`)
      const labels = list(props.labels, "A chart's `labels`", "A chart needs at least one label.").map((l, i) => (isNumber(l) ? String(l) : text(l, `Label ${i + 1}`)))
      const series = list(props.series, "A chart's `series`", "A chart needs at least one series.").map((entry, i) => {
        const fields = record(entry, `Series ${i + 1}`), name = text(fields.name, `Series ${i + 1}'s \`name\``)
        const values = list(fields.values, `${name}'s \`values\``).map((v) => (isNumber(v) ? v : fail(`${name}'s values are numbers.`)))
        if (values.length !== labels.length) fail(`${name} has ${values.length} values for ${labels.length} labels. Give one value for each label.`)
        return { name, values }
      })
      if (labels.length * (series.length + 1) > 400) fail("A chart holds at most 400 labels and values together. Use fewer labels or fewer series, or show the data as a table.")
      const unit = trimString(props.unit)
      const drawn = mermaid(["xychart-beta", `    x-axis [${labels.map(quoted).join(", ")}]`, ...(unit ? [`    y-axis ${quoted(unit)}`] : []), ...series.map(({ name, values }) => `    ${form} ${quoted(name)} [${values.join(", ")}]`)].join("\n"))
      if (drawn.length > CHART_CHARS) fail(`A chart holds at most ${CHART_CHARS} characters as Mermaid source, and this one has ${drawn.length}. Shorten its labels, series names or unit, or round its values.`)
      return { type: "markdown", text: drawn }
    },
  },
  diagram: {
    description: "A Mermaid diagram, such as a flowchart, a sequence diagram, a state diagram or an ER diagram. Use it for structure and flow, not for amounts.",
    props: { mermaid: str("The diagram's Mermaid source, starting with its type, such as `flowchart TD`.") }, required: ["mermaid"],
    draw: (props) => ({ type: "markdown", text: mermaid(text(props.mermaid, "A diagram's `mermaid`")) }),
  },
  actions: {
    description: "Buttons for what the user may want next. A press sends the option's text to you as the user's next message, so write each option as the user would say it, in a few words. At most 80 characters each.",
    props: { options: arr(str(), { minItems: 1 }) }, required: ["options"],
    draw: (props) => ({
      type: "actions",
      options: list(props.options, "The actions' `options`", "Actions need at least one option.").map((option, i) => {
        const words = text(option, `Option ${i + 1}`).replace(/\s+/g, " ")
        return words.length > 80 ? fail(`Option ${i + 1} has ${words.length} characters. An option fits a button: at most 80, in a few words.`) : words
      }),
    }),
  },
}
