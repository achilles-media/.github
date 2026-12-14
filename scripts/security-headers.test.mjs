import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkHeaders, parseHeaders } from './security-headers.mjs'

const COMPLETE = `# site headers
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`

test('Accept all three global protections', () => {
  assert.deepEqual(checkHeaders(COMPLETE), [])
})

test('Ignore case', () => {
  const text = '/*\n  x-content-type-options: NoSniff\n  x-frame-options: sameorigin\n  referrer-policy: no-referrer\n'
  assert.deepEqual(checkHeaders(text), [])
})

test('Accept CSP frame-ancestors', () => {
  const text = COMPLETE.replace(
    'X-Frame-Options: DENY',
    "Content-Security-Policy: default-src 'self'; frame-ancestors 'none'"
  )
  assert.deepEqual(checkHeaders(text), [])
})

test('Report each missing header', () => {
  for (const [line, expected] of [
    ['  X-Content-Type-Options: nosniff\n', /X-Content-Type-Options/],
    ['  X-Frame-Options: DENY\n', /framing/],
    ['  Referrer-Policy: strict-origin-when-cross-origin\n', /Referrer-Policy/]
  ]) {
    const issues = checkHeaders(COMPLETE.replace(line, ''))
    assert.equal(issues.length, 1, line)
    assert.match(issues[0], expected)
  }
})

test('Require global protection', () => {
  const issues = checkHeaders(COMPLETE.replace('/*\n', '/pagina.html\n'))
  assert.equal(issues.length, 4)
  assert.match(issues[0], /missing rule "\/\*"/)
})

test('Reject unsafe values', () => {
  assert.match(checkHeaders(COMPLETE.replace('nosniff', 'sniff'))[0], /nosniff/)
  assert.match(checkHeaders(COMPLETE.replace('DENY', 'ALLOWALL'))[0], /framing/)
  assert.match(checkHeaders(COMPLETE.replace('strict-origin-when-cross-origin', 'unsafe-url'))[0], /unsafe-url/)
})

test('Reject removals', () => {
  const issues = checkHeaders(`${COMPLETE}/embed/*\n  ! X-Frame-Options\n`)
  assert.deepEqual(issues, ['rule "/embed/*" removes header x-frame-options'])
})

test('Report missing headers and wildcard', () => {
  assert.equal(checkHeaders('').length, 4)
})

test('Parse rules and skip comments', () => {
  const rules = parseHeaders(COMPLETE)
  assert.deepEqual(
    rules.map((rule) => rule.path),
    ['/*', '/assets/*']
  )
  assert.equal(rules[1].headers.get('cache-control'), 'public, max-age=31536000, immutable')
})
