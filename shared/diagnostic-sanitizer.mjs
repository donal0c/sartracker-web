const SECRET_KEY_SOURCE = String.raw`(?:auth(?:entication|orization)?|password|secret|token|credential|cookie|session|api[-_ ]?key|pass[-_ ]?phrase|recovery[-_ ]?code)`
const MAX_STRUCTURED_DIAGNOSTIC_BYTES = 32 * 1024
const MAX_STRUCTURED_DIAGNOSTIC_DEPTH = 12
const MAX_STRUCTURED_DIAGNOSTIC_ELEMENTS = 4_096
const MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS = 512
const STRUCTURED_DIAGNOSTIC_LIMIT_MARKER = '[redacted-structured-value-too-large]'
const UNSUPPORTED_DIAGNOSTIC_VALUE_MARKER = '[redacted-unsupported-value]'
const SECRET_KEY_PATTERN = new RegExp(SECRET_KEY_SOURCE, 'i')
const COORDINATE_KEY_PATTERN = /^(?:lat|lon|lng|latitude|longitude|coordinate|coordinates|bounds)$/i
const TEXT_FIELD_PATTERN = /"(?=[{[]\s*\\")|\{\s*"|\[\s*["{[]|\b([a-z0-9_.-]+(?:[ \t]+(?:phrase|key|code))?)\\?["']?\s*([:=])[ \t]*/gi
const AUTH_HEADER_PATTERN = /\b(Authorization\s*:\s*)(?:Bearer|Basic)\s+\S+/gi
const AUTH_TOKEN_PATTERN = /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi
const URL_CREDENTIALS_PATTERN = /\b(https?:\/\/)[^/\s@]+@/gi
const URL_QUERY_CREDENTIALS_PATTERN = new RegExp(
  `([?&][A-Za-z0-9_.-]*${SECRET_KEY_SOURCE}[A-Za-z0-9_.-]*=)[^&#\\s]+`,
  'gi',
)
const HOME_PATH_PATTERNS = Object.freeze([
  [/(\/(?:home|Users)\/)[^/\s\\"]+/g, '$1[redacted]'],
  [/([A-Za-z]:\\Users\\)[^\\\s"]+/g, '$1[redacted]'],
])
const PRIVATE_SYSTEM_PATH_PATTERNS = Object.freeze([
  [/(\/(?:private|tmp|var)\/)[^\s\\\\"]+/g, '$1[redacted]'],
])

function diagnosticByteLength(value) {
  return new TextEncoder().encode(value).byteLength
}

/** Sanitize a bounded log field, or a full report with separate per-event limits. */
function sanitizeDiagnosticText(input, sensitiveValues = new Set(), { bounded = true, depth = 0 } = {}) {
  if (depth > MAX_STRUCTURED_DIAGNOSTIC_DEPTH) return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  if (bounded) {
    const structured = parseStructuredDiagnosticText(input)
    if (structured === STRUCTURED_DIAGNOSTIC_LIMIT_MARKER) return structured
    if (structured !== null) {
      const known = collectSensitiveValues(structured, '', sensitiveValues)
      return boundDiagnosticText(JSON.stringify(
        sanitizeDiagnosticValue(structured, '', known, createDiagnosticTraversalBudget(), depth),
      ))
    }
  }

  let sanitized = redactTextFields(String(input), sensitiveValues, depth)
    .replace(AUTH_HEADER_PATTERN, '$1[redacted]')
    .replace(AUTH_TOKEN_PATTERN, '[redacted]')
    .replace(URL_CREDENTIALS_PATTERN, '$1[redacted]@')
    .replace(URL_QUERY_CREDENTIALS_PATTERN, '$1[redacted]')

  for (const [pattern, replacement] of HOME_PATH_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement)
  }
  for (const [pattern, replacement] of PRIVATE_SYSTEM_PATH_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement)
  }

  const redacted = redactSensitiveValues(sanitized, sensitiveValues)
  return bounded ? boundDiagnosticText(redacted) : redacted
}

/**
 * Recursively redacts diagnostic values before writing them to app-owned logs.
 */
function sanitizeDiagnosticValue(
  value,
  key = '',
  sensitiveValues,
  budget = createDiagnosticTraversalBudget(),
  depth = 0,
) {
  const knownSensitiveValues = sensitiveValues ?? collectSensitiveValues(value, key)
  if (!consumeDiagnosticTraversalNode(budget, depth)) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  if (SECRET_KEY_PATTERN.test(key)) {
    return '[redacted]'
  }
  if (knownSensitiveValues.has(value)) {
    return '[redacted]'
  }
  if (COORDINATE_KEY_PATTERN.test(key)) {
    return '[coordinate-redacted]'
  }
  if (typeof value === 'string') {
    if (knownSensitiveValues.has(value)) {
      return '[redacted]'
    }
    const structured = parseStructuredDiagnosticText(value)
    if (structured === STRUCTURED_DIAGNOSTIC_LIMIT_MARKER) {
      return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
    }
    if (structured !== null) {
      const encodedSensitiveValues = collectSensitiveValues(structured, '', new Set(knownSensitiveValues))
      return sanitizeDiagnosticValue(structured, '', encodedSensitiveValues, budget, depth + 1)
    }
    return sanitizeDiagnosticText(value, knownSensitiveValues, { depth })
  }
  if (Array.isArray(value)) {
    const values = readOwnArrayDataValues(value)
    if (values === null) {
      return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
    }
    return values.map((item) => sanitizeDiagnosticValue(item, '', knownSensitiveValues, budget, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    return sanitizeDiagnosticFieldsWithContext(value, new Set(), knownSensitiveValues, budget, depth)
  }
  if (typeof value === 'bigint') {
    return UNSUPPORTED_DIAGNOSTIC_VALUE_MARKER
  }
  return value
}

/**
 * Returns a recursive sanitized copy of an object-like diagnostics payload.
 */
function sanitizeDiagnosticFields(fields, reservedKeys = new Set()) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    return {}
  }
  const entries = readOwnEnumerableDataEntries(fields)
  if (entries === null) return { diagnosticFields: STRUCTURED_DIAGNOSTIC_LIMIT_MARKER }
  if (entries.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) {
    return { diagnosticFields: STRUCTURED_DIAGNOSTIC_LIMIT_MARKER }
  }

  return sanitizeDiagnosticFieldsWithContext(
    fields,
    reservedKeys,
    collectSensitiveValues(fields),
    createDiagnosticTraversalBudget(),
    0,
    reservedKeys.size === 0,
  )
}

/** Sanitizes structured diagnostics while carrying known secret values through arrays. */
function sanitizeDiagnosticFieldsWithContext(fields, reservedKeys, sensitiveValues, budget, depth, compactOversized = true) {
  if (!consumeDiagnosticTraversalNode(budget, depth)) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  const entries = readOwnEnumerableDataEntries(fields)
  if (entries === null || entries.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  const sanitized = Object.create(null)
  for (const [key, value] of entries) {
    if (reservedKeys.has(key) || key === 'toJSON') {
      continue
    }
    sanitized[key] = sanitizeDiagnosticValue(value, key, sensitiveValues, budget, depth + 1)
  }
  return boundStructuredDiagnosticValue(sanitized, compactOversized)
}

/** Collects string values held by secret-bearing keys for repeated-value redaction. */
function collectSensitiveValues(
  value,
  key = '',
  sensitiveValues = new Set(),
  budget = createDiagnosticTraversalBudget(),
  depth = 0,
) {
  if (!consumeDiagnosticTraversalNode(budget, depth)) {
    return sensitiveValues
  }
  if (SECRET_KEY_PATTERN.test(key)) {
    collectStringValues(value, sensitiveValues, budget, depth + 1)
    return sensitiveValues
  }
  if (typeof value === 'string') {
    const structured = parseStructuredDiagnosticText(value)
    if (structured !== null && structured !== STRUCTURED_DIAGNOSTIC_LIMIT_MARKER) {
      collectSensitiveValues(structured, '', sensitiveValues, budget, depth + 1)
    }
    return sensitiveValues
  }
  if (Array.isArray(value)) {
    const values = readOwnArrayDataValues(value)
    if (values === null) {
      return sensitiveValues
    }
    for (const item of values) {
      collectSensitiveValues(item, '', sensitiveValues, budget, depth + 1)
    }
    return sensitiveValues
  }
  if (value !== null && typeof value === 'object') {
    const entries = readOwnEnumerableDataEntries(value)
    if (entries === null || entries.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) {
      return sensitiveValues
    }
    for (const [nestedKey, nestedValue] of entries) {
      collectSensitiveValues(nestedValue, nestedKey, sensitiveValues, budget, depth + 1)
    }
  }
  return sensitiveValues
}

/** Collects primitive leaves from a secret-bearing structured value. */
function collectStringValues(value, sensitiveValues, budget, depth) {
  if (!consumeDiagnosticTraversalNode(budget, depth)) {
    return
  }
  if (typeof value === 'string' && value !== '') {
    sensitiveValues.add(value)
    const structured = parseStructuredDiagnosticText(value)
    if (structured !== null && structured !== STRUCTURED_DIAGNOSTIC_LIMIT_MARKER) {
      collectStringValues(structured, sensitiveValues, budget, depth + 1)
    }
    return
  }
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint') {
    sensitiveValues.add(value)
    return
  }
  if (Array.isArray(value)) {
    const values = readOwnArrayDataValues(value)
    if (values === null) {
      return
    }
    for (const item of values) {
      collectStringValues(item, sensitiveValues, budget, depth + 1)
    }
    return
  }
  if (value !== null && typeof value === 'object') {
    const entries = readOwnEnumerableDataEntries(value)
    if (entries === null || entries.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) return
    for (const [, nestedValue] of entries) {
      collectStringValues(nestedValue, sensitiveValues, budget, depth + 1)
    }
  }
}

/** Read enumerable own data properties without executing caller-provided getters. */
function readOwnEnumerableDataEntries(value) {
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    return null
  }
  if (keys.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) return null

  const entries = []
  for (const key of keys) {
    let descriptor
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return null
    }
    if (descriptor === undefined || descriptor.enumerable !== true) continue
    entries.push([
      key,
      Object.hasOwn(descriptor, 'value') ? descriptor.value : UNSUPPORTED_DIAGNOSTIC_VALUE_MARKER,
    ])
  }
  return entries
}

/** Read bounded array elements through descriptors so accessors are never invoked. */
function readOwnArrayDataValues(value) {
  if (value.length > MAX_STRUCTURED_DIAGNOSTIC_CONTAINER_ELEMENTS) return null
  const values = []
  for (let index = 0; index < value.length; index += 1) {
    let descriptor
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    } catch {
      return null
    }
    if (descriptor === undefined || descriptor.enumerable !== true) {
      values.push(undefined)
    } else {
      values.push(Object.hasOwn(descriptor, 'value') ? descriptor.value : UNSUPPORTED_DIAGNOSTIC_VALUE_MARKER)
    }
  }
  return values
}

/** Parses an encoded structured diagnostic value without treating ordinary text as JSON. */
function parseStructuredDiagnosticText(input) {
  const text = String(input).trim()
  if (!text.startsWith('{') && !text.startsWith('[')) {
    return null
  }
  if (diagnosticByteLength(text) > MAX_STRUCTURED_DIAGNOSTIC_BYTES) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Bounds free-form diagnostic text after redaction while retaining a visible failure marker. */
function boundDiagnosticText(value) {
  return diagnosticByteLength(value) > MAX_STRUCTURED_DIAGNOSTIC_BYTES
    ? STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
    : value
}

/** Bounds structured diagnostic output after recursive redaction. */
function boundStructuredDiagnosticValue(value, compactOversized = true) {
  const serialized = safeJsonStringify(value)
  if (serialized === null || diagnosticByteLength(serialized) <= MAX_STRUCTURED_DIAGNOSTIC_BYTES) {
    return serialized === null ? STRUCTURED_DIAGNOSTIC_LIMIT_MARKER : value
  }
  if (!compactOversized) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  if (Array.isArray(value)) {
    return STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }

  const compact = Object.assign(Object.create(null), value)
  const candidates = Object.keys(compact)
    .filter((key) => compact[key] !== STRUCTURED_DIAGNOSTIC_LIMIT_MARKER)
    .sort((left, right) => {
      const leftValue = compact[left]
      const rightValue = compact[right]
      const leftComplexity = leftValue !== null && typeof leftValue === 'object' ? 1 : 0
      const rightComplexity = rightValue !== null && typeof rightValue === 'object' ? 1 : 0
      if (leftComplexity !== rightComplexity) return rightComplexity - leftComplexity
      return (safeJsonStringify(rightValue)?.length ?? 0) - (safeJsonStringify(leftValue)?.length ?? 0)
    })
  for (const key of candidates) {
    if (safeJsonStringify(compact) !== null
      && diagnosticByteLength(safeJsonStringify(compact)) <= MAX_STRUCTURED_DIAGNOSTIC_BYTES) break
    compact[key] = STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
  }
  const compactJson = safeJsonStringify(compact)
  return compactJson !== null && diagnosticByteLength(compactJson) <= MAX_STRUCTURED_DIAGNOSTIC_BYTES
    ? compact
    : STRUCTURED_DIAGNOSTIC_LIMIT_MARKER
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/** Creates a per-field budget for recursive diagnostic collection and sanitization. */
function createDiagnosticTraversalBudget() {
  return { elements: 0 }
}

/** Enforces bounded recursive diagnostic traversal before visiting another value. */
function consumeDiagnosticTraversalNode(budget, depth) {
  if (depth > MAX_STRUCTURED_DIAGNOSTIC_DEPTH || budget.elements >= MAX_STRUCTURED_DIAGNOSTIC_ELEMENTS) {
    return false
  }
  budget.elements += 1
  return true
}

/** Replaces known secret values wherever they were repeated in a diagnostic string. */
function redactSensitiveValues(input, sensitiveValues) {
  let redacted = input
  for (const value of [...sensitiveValues].sort((left, right) => String(right).length - String(left).length)) {
    redacted = redactSensitiveValueOccurrences(redacted, value)
  }
  return redacted
}

function redactSensitiveValueOccurrences(input, value) {
  const needle = String(value)
  if (needle === '') return input
  if (needle.length >= 4) return input.replaceAll(needle, '[redacted]')
  let result = ''
  let cursor = 0
  while (cursor < input.length) {
    const matchIndex = input.indexOf(needle, cursor)
    if (matchIndex < 0) return result + input.slice(cursor)
    const before = matchIndex === 0 ? '' : input[matchIndex - 1]
    const after = input[matchIndex + needle.length] ?? ''
    const boundary = !/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)
    result += input.slice(cursor, matchIndex)
    result += boundary ? '[redacted]' : needle
    cursor = matchIndex + needle.length
  }
  return result
}

/** Resume at a section or known diagnostic label. Arbitrary labels such as
 * "name:" may still belong to a broken private object, even without indentation. */
function startsRecord(text, start) {
  const rest = text.slice(start)
  return /^\[(?!(?:true|false|null)\])[a-z][\w-]*\][ \t\r]*(?:$|\n)/i.test(rest)
    || /^(?:status|health|app status|tracking mode|layer catalog state|event count|last success|poll count):/i.test(rest)
}

/** Include all folded lines, even when they look like separate assignments. */
function fieldEnd(text, start) {
  let end = text.indexOf('\n', start)
  while (end !== -1 && /[ \t]/.test(text[end + 1] ?? '')) {
    end = text.indexOf('\n', end + 1)
  }
  return end === -1 ? text.length : end
}

/** Keep ambiguous JSON remnants private until an independent record begins. */
function brokenEnd(text, start) {
  let end = fieldEnd(text, start)
  while (end < text.length && !startsRecord(text, end + 1)) {
    const next = text[end + 1]
    if ((next === '{' || next === '[') && !expectsNestedValue(text, end)) break
    end = fieldEnd(text, end + 1)
  }
  return end
}

/** A new container following a colon, comma or opening array can be private. */
function expectsNestedValue(text, offset) {
  let i = offset - 1
  while (i >= 0 && /\s/.test(text[i])) i--
  return text[i] === ':' || text[i] === ',' || text[i] === '['
}

/** Return -1 for an unterminated value instead of consuming unrelated sections. */
function valueEnd(text, start) {
  let quote = ''
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n') {
      if (startsRecord(text, i + 1)) return -1
      // JSON strings cannot contain a literal newline. A later event's
      // opening quote must never close a broken plain-text field either.
      if (quote && (depth > 0 || text[i + 1] === '{' || text[i + 1] === '[')) return -1
    }
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{' || ch === '[') {
      // Avoid rescanning the entire report for every consecutive truncated event.
      if (depth && !expectsNestedValue(text, i)) return -1
      depth++
    }
    else if (ch === '}' || ch === ']') depth--
    if (!quote && depth === 0) return i + 1
  }
  return -1
}

/** Consume a private field before interpreting any of its contents as log fields. */
function privateFieldEnd(text, match, offset) {
  let start = offset
  const newline = text.startsWith('\r\n', start) ? start + 1 : start
  if (text[newline] === '\n' && !startsRecord(text, newline + 1)) {
    start = newline + 1
    while (text[start] === ' ' || text[start] === '\t') start++
  }
  const afterContainer = ['"', "'", '{', '['].includes(text[start]) ? valueEnd(text, start) : start
  if (afterContainer === -1) return brokenEnd(text, start)
  const end = fieldEnd(text, afterContainer)
  const firstBreak = text.indexOf('\n', offset)
  if (firstBreak !== -1 && firstBreak < end) return end

  // Only resume at adjacent fields in single-line logs or URL parameters.
  if (/[?&]/.test(text[match.index - 1] ?? '')) {
    const nextParam = text.indexOf('&', start)
    if (nextParam >= 0 && nextParam < end) return nextParam
  } else if (match[2] === '=' && !/cookie|auth/i.test(match[1])) {
    const prefix = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index)
    if (afterContainer > start || /\b[\w.-]+=\S+\s+$/.test(prefix)) {
      const adjacent = text.slice(afterContainer, end).search(/\s+[\w.-]+=/)
      if (adjacent >= 0) return afterContainer + adjacent
    }
  }
  return end
}

/**
 * Walk mixed prose and JSON in source order. A private assignment consumes
 * its value before any embedded JSON can be mistaken for an independent event.
 * An ordinary JSON event keeps safe siblings and redacts repeated values.
 */
function redactTextFields(text, sensitiveValues, depth) {
  const pattern = new RegExp(TEXT_FIELD_PATTERN)
  let result = ''
  let cursor = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const key = match[1]
    if (key === undefined) {
      const end = valueEnd(text, match.index)
      if (end === -1) {
        result += text.slice(cursor, match.index) + '[redacted-invalid-json]'
        cursor = brokenEnd(text, match.index)
        pattern.lastIndex = cursor
        continue
      }
      const raw = text.slice(match.index, end)
      let data
      try {
        data = parseStructuredDiagnosticText(raw.startsWith('"') ? JSON.parse(raw) : raw)
      } catch {
        data = null
      }
      result += text.slice(cursor, match.index)
      if (data === null) result += '[redacted-invalid-json]'
      else if (data === STRUCTURED_DIAGNOSTIC_LIMIT_MARKER) result += data
      else {
        const known = collectSensitiveValues(data, '', new Set(sensitiveValues))
        result += JSON.stringify(sanitizeDiagnosticValue(data, '', known, createDiagnosticTraversalBudget(), depth))
      }
      cursor = data === null ? fieldEnd(text, end) : end
    } else {
      if (!SECRET_KEY_PATTERN.test(key)) continue
      result += text.slice(cursor, pattern.lastIndex) + '[redacted]'
      cursor = privateFieldEnd(text, match, pattern.lastIndex)
    }
    pattern.lastIndex = cursor
  }
  return result + text.slice(cursor)
}

/** The caller applies report limits after filtering whole events. */
function sanitizeReportText(input) {
  return sanitizeDiagnosticText(input, new Set(), { bounded: false })
}

export {
  sanitizeReportText,
  SECRET_KEY_PATTERN,
  sanitizeDiagnosticFields,
  sanitizeDiagnosticText,
  sanitizeDiagnosticValue,
}
