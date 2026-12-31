import { createRequire } from 'node:module'
import { sanitizeReportText } from '../../shared/diagnostic-sanitizer.mjs'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { sanitizeDiagnosticFields, sanitizeDiagnosticText, sanitizeDiagnosticValue } = require(
  '../../electron/diagnostic-sanitizer.cjs',
) as {
  readonly sanitizeDiagnosticFields: (
    fields: Record<string, unknown>,
  ) => Record<string, unknown>
  readonly sanitizeDiagnosticText: (input: unknown) => string
  readonly sanitizeDiagnosticValue: (value: unknown) => unknown
}

const PASSPHRASE_SENTINEL = 'Archive-Passphrase-Sentinel-9!'
const RECOVERY_CODE_SENTINEL = 'ARCH-RECOVERY-SENTINEL-7Z'

describe('electron diagnostic sanitizer', () => {
  it.each([
    'Authorization: Bearer\r\n  SyntheticTail',
    'Cookie: test=First;\n  second=SyntheticTail\n\tthird=Private',
    'passphrase: word1\n  SyntheticTail',
    'layer error: {"type": "cut off',
    'warning: ["broken\n  SyntheticTail',
    "token: 'First\n  SyntheticTail",
    'payload: {"password":\n"SyntheticTail"',
    'payload: {"password":} SyntheticTail\n  SyntheticTail',
    'payload: {"password":"First",}\n\tSyntheticTail',
    'payload: {"auth":\n{"private":"SyntheticTail"}',
    'payload: {"auth": {\n  "nested": "SyntheticTail"',
    'payload: {"auth": {\nname: SyntheticTail\n}',
    'auth: {\nname: SyntheticTail\n}',
    'secret: {"nested":"SyntheticTail"',
    'token:',
  ])('recovers safe records after a broken or folded field %j [DON-458]', fragment => {
    const report = [
      fragment, 'status: healthy', '[tracking]', '{"event":"poll_ok"}',
      JSON.stringify({ retries: 3, cookie: { nested: ['Private'] } }, null, 2),
      '[warnings]', 'no warnings',
    ].join('\n')
    const safe = sanitizeReportText(report)
    expect(safe).not.toMatch(/SyntheticTail|First|Private|word1/)
    expect(safe).toContain('status: healthy\n[tracking]\n{"event":"poll_ok"}')
    expect(safe).toContain('"retries":3')
    expect(safe).toContain('[warnings]\nno warnings')
    expect(sanitizeReportText(safe)).toBe(safe)
  })

  it('resumes at an independent event and retains valid multiline arrays [DON-458]', () => {
    const report = 'token: "First\n{"event":"ok"}\npayload: {"valid":\n[true]\n}'
    expect(sanitizeReportText(report)).toBe('token: [redacted]\n{"event":"ok"}\npayload: {"valid":[true]}')
  })

  it('keeps secrets private in mixed text and nested encoded records [DON-458]', () => {
    const text = [
      'Cookie: {"id":"Dummy Tail","next":"Second"}; more=Third',
      'passphrase=[redacted] Tail',
      'recovery code: "Dummy\nTail"',
      'Authorization: Basic Dummy Tail',
      'Authorization: Basic DummyTail==',
      'payload: ' + JSON.stringify(JSON.stringify({ cookie: 'Dummy Tail' })),
      'auth: Dummy private=Tail',
      'password: Dummy private=Tail',
      'password=Dummy private=Tail',
      'payload: ' + JSON.stringify({ 'Set-Cookie': ['Dummy Tail'], copy: 'Dummy Tail', count: 7 }),
      'status: healthy',
    ].join('\n')
    const safe = sanitizeDiagnosticText(text)
    expect(safe).not.toMatch(/Tail|Dummy|Second|Third/)
    expect(safe).toContain('"count":7')
    expect(safe).toContain('status: healthy')
  })

  it('redacts archive custody secrets across common free-form key variants [DON-248]', () => {
    const sanitized = sanitizeDiagnosticText(
      [
        `passphrase=${PASSPHRASE_SENTINEL}`,
        `PassPhrase: ${PASSPHRASE_SENTINEL}`,
        `pass_phrase=${PASSPHRASE_SENTINEL}`,
        `pass-phrase: ${PASSPHRASE_SENTINEL}`,
        `recoveryCode=${RECOVERY_CODE_SENTINEL}`,
        `RecoveryCode: ${RECOVERY_CODE_SENTINEL}`,
        `recovery_code=${RECOVERY_CODE_SENTINEL}`,
        `recovery-code: ${RECOVERY_CODE_SENTINEL}`,
      ].join('\n'),
    )

    expect(sanitized).not.toContain(PASSPHRASE_SENTINEL)
    expect(sanitized).not.toContain(RECOVERY_CODE_SENTINEL)
    expect(sanitized.match(/\[redacted\]/g)).toHaveLength(8)
  })

  it('recursively redacts archive custody fields across common structured key variants [DON-248]', () => {
    const sanitized = sanitizeDiagnosticFields({
      passphrase: PASSPHRASE_SENTINEL,
      PassPhrase: PASSPHRASE_SENTINEL,
      pass_phrase: PASSPHRASE_SENTINEL,
      'pass-phrase': PASSPHRASE_SENTINEL,
      nested: {
        recoveryCode: RECOVERY_CODE_SENTINEL,
        RecoveryCode: RECOVERY_CODE_SENTINEL,
        recovery_code: RECOVERY_CODE_SENTINEL,
        'recovery-code': RECOVERY_CODE_SENTINEL,
      },
    })
    const serialized = JSON.stringify(sanitized)

    expect(serialized).not.toContain(PASSPHRASE_SENTINEL)
    expect(serialized).not.toContain(RECOVERY_CODE_SENTINEL)
    expect(serialized.match(/\[redacted\]/g)).toHaveLength(8)
  })

  it('redacts sensitive values repeated inside nested arrays [DON-237]', () => {
    const secret = 'C17-Main-Nested-Array-Secret-9!'
    const sanitized = sanitizeDiagnosticFields({
      token: secret,
      nested: { values: [secret] },
    })

    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain(secret)
    expect(serialized).toContain('[redacted]')
  })

  it('redacts numeric secrets when they are repeated inside nested arrays', () => {
    const secret = 987654321987
    const sanitized = sanitizeDiagnosticFields({
      token: secret,
      nested: { values: [secret] },
    })

    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain(String(secret))
    expect(sanitized).toEqual({
      token: '[redacted]',
      nested: { values: ['[redacted]'] },
    })
  })

  it('preserves unrelated fields when a large diagnostic branch reaches its traversal budget', () => {
    const sanitized = sanitizeDiagnosticValue({
      missionId: 'mission-123',
      crash: 'uncaught exception',
      devices: Array.from({ length: 300 }, (_, index) => ({
        id: `device-${index}`,
        latitude: 52 + index / 1000,
        longitude: -9 - index / 1000,
        details: 'x'.repeat(200),
      })),
    }) as Record<string, unknown>

    expect(sanitized).toMatchObject({
      missionId: 'mission-123',
      crash: 'uncaught exception',
    })
    expect(JSON.stringify(sanitized)).toContain('[redacted-structured-value-too-large]')
  })

  it('produces the same redaction regardless of sibling property order', () => {
    const secret = 'order-sensitive-secret-9!'
    const first = sanitizeDiagnosticValue({
      alpha: { token: '[redacted]', copy: secret },
      real: { token: secret },
    })
    const second = sanitizeDiagnosticValue({
      real: { token: secret },
      alpha: { token: '[redacted]', copy: secret },
    })

    expect((first as Record<string, { copy?: unknown }>).alpha.copy).toBe('[redacted]')
    expect((second as Record<string, { copy?: unknown }>).alpha.copy).toBe('[redacted]')
    expect(JSON.stringify(first)).not.toContain(secret)
    expect(JSON.stringify(second)).not.toContain(secret)
  })

  it('fails visibly and bounds oversized and over-element structured values [DON-237]', () => {
    const secret = 'C17-Oversized-Main-Secret-9!'
    const oversized = JSON.stringify({ token: secret, padding: 'x'.repeat(40_000) })
    const tooManyElements = { values: Array.from({ length: 513 }, () => secret) }
    const oversizedPlainText = 'x'.repeat(40_000)

    const sanitized = sanitizeDiagnosticFields({ oversized, tooManyElements, oversizedPlainText })
    const serialized = JSON.stringify(sanitized)

    expect(serialized).not.toContain(secret)
    expect(serialized).toContain('[redacted-structured-value-too-large]')
  })

  it('redacts credentials in generic diagnostic URL query text [DON-237]', () => {
    const secret = 'C17-Query-Credential-9!'
    const authSecret = 'C17-Auth-Credential-9!'
    const compoundSecret = 'C17-Compound-Credential-9!'
    const sanitized = sanitizeDiagnosticText(
      [
        `https://host.example/api?session=${secret}&access_token=${compoundSecret}`,
        `https://host.example/api?auth=${authSecret}`,
        `auth=${authSecret} auth: ${authSecret} authToken=${compoundSecret}`,
        `{"apiKey":"${compoundSecret}"}`,
      ].join('\n'),
    )

    expect(sanitized).not.toContain(secret)
    expect(sanitized).not.toContain(authSecret)
    expect(sanitized).not.toContain(compoundSecret)
    expect(sanitized).toContain('?session=[redacted]')
    expect(sanitized).toContain('?auth=[redacted]')
    expect(sanitized).toContain('&access_token=[redacted]')
  })

  it('redacts assignment values without dropping adjacent diagnostic context', () => {
    const sanitized = sanitizeDiagnosticText(
      'before=keep passphrase="quoted secret value" after=keep recovery-code=short-code tail=keep',
    )

    expect(sanitized).toBe('before=keep passphrase=[redacted] after=keep recovery-code=[redacted] tail=keep')
  })

  it('redacts private temporary and system paths from legacy diagnostic text [DON-237]', () => {
    const sanitized = sanitizeDiagnosticText(
      [
        'database: /private/var/folders/operator-private/mission.sqlite',
        'cache: /tmp/sartracker/operator-private/runtime.log',
        'system: /var/lib/sartracker/operator-private/state.db',
      ].join('\n'),
    )

    expect(sanitized).not.toContain('/private/var/folders/operator-private')
    expect(sanitized).not.toContain('/tmp/sartracker/operator-private')
    expect(sanitized).not.toContain('/var/lib/sartracker/operator-private')
    expect(sanitized).toContain('/private/[redacted]')
    expect(sanitized).toContain('/tmp/[redacted]')
    expect(sanitized).toContain('/var/[redacted]')
  })

  it('keeps escaped quotes intact while redacting private paths', () => {
    const sanitized = sanitizeDiagnosticText('legacy payload: \\"/tmp/mission.db\\"')

    expect(sanitized).toBe('legacy payload: \\"/tmp/[redacted]\\"')
  })
})
