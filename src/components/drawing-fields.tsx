import { describeSavedTextOverLimit } from '../lib/saved-text-limit'

export function Field(props: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly inputType?: 'text' | 'number' | 'date'
  readonly min?: number
  readonly max?: number
  readonly maxLength?: number | undefined
  /** The save step's limit for this text; the field says so when it is passed [DON-478]. */
  readonly savedLimit?: number
  readonly required?: boolean
  readonly requiredTestId?: string
}) {
  const required = props.required ?? false
  const tooLong = describeFieldOverLimit(props)

  return (
    <label className="block text-sm text-stone-200">
      <span className={`text-xs uppercase tracking-[0.2em] ${required ? 'text-rose-300' : 'text-stone-300'}`}>
        {props.label}
        {required ? (
          <span
            className="ml-2 rounded border border-rose-200 bg-rose-600 px-1.5 py-0.5 text-[10px] font-black text-white"
            data-testid={props.requiredTestId}
          >
            Required
          </span>
        ) : null}
      </span>
      <input
        className={`mt-2 w-full rounded-lg border bg-stone-950 px-3 py-2 text-sm text-stone-100 ${
          required ? 'border-rose-400 shadow-[0_0_0_1px_rgba(251,113,133,0.35)]' : 'border-stone-700'
        }`}
        data-testid={props.testId}
        max={props.max}
        maxLength={props.savedLimit ?? props.maxLength}
        min={props.min}
        onChange={(event) => props.onChange(event.target.value)}
        aria-invalid={tooLong !== null || undefined}
        type={props.inputType ?? 'text'}
        value={props.value}
      />
      {tooLong !== null ? <span className="mt-1 block text-xs text-rose-300" role="alert">{tooLong}</span> : null}
    </label>
  )
}

/** Says when a field holds more than its save step accepts. */
function describeFieldOverLimit(props: {
  readonly label: string
  readonly value: string
  readonly savedLimit?: number
}): string | null {
  return props.savedLimit === undefined ? null
    : describeSavedTextOverLimit(props.label, props.value.trim(), props.savedLimit)
}

export function TextAreaField(props: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly testId: string
  readonly maxLength?: number | undefined
  /** The save step's limit. Not a typing cap: that would cut pasted text without a word [DON-478]. */
  readonly savedLimit?: number
}) {
  const tooLong = describeFieldOverLimit(props)
  return (
    <label className="block text-sm text-stone-200">
      <span className="text-xs uppercase tracking-[0.2em] text-stone-300">{props.label}</span>
      <textarea
        aria-invalid={tooLong !== null || undefined}
        className="mt-2 min-h-28 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
        data-testid={props.testId}
        maxLength={props.maxLength}
        onChange={(event) => props.onChange(event.target.value)}
        value={props.value}
      />
      {tooLong !== null ? <span className="mt-1 block text-xs text-rose-300" role="alert">{tooLong}</span> : null}
    </label>
  )
}

export function SelectField<TOption extends string>(props: {
  readonly label: string
  readonly value: TOption
  readonly onChange: (value: TOption) => void
  readonly options: readonly TOption[]
  readonly testId: string
  readonly renderLabel?: (value: TOption) => string
}) {
  return (
    <label className="block text-sm text-stone-200">
      <span className="text-xs uppercase tracking-[0.2em] text-stone-300">{props.label}</span>
      <select
        className="mt-2 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100"
        data-testid={props.testId}
        onChange={(event) => props.onChange(event.target.value as TOption)}
        value={props.value}
      >
        {props.options.map((option) => (
          <option key={option} value={option}>
            {props.renderLabel?.(option) ?? option}
          </option>
        ))}
      </select>
    </label>
  )
}

export function ReadOnlyGrid(props: {
  readonly items: readonly { label: string; value: string; testId?: string }[]
}) {
  return (
    <section className="grid gap-4 md:grid-cols-2">
      {props.items.map((item) => (
        <div
          className="rounded-2xl border border-stone-700 bg-stone-950/60 p-4"
          data-testid={item.testId}
          key={item.label}
        >
          <p className="text-xs uppercase tracking-[0.2em] text-stone-300">{item.label}</p>
          <p className="mt-2 text-sm text-stone-100">{item.value}</p>
        </div>
      ))}
    </section>
  )
}
