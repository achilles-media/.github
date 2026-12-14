#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROTECTED = ['x-content-type-options', 'x-frame-options', 'content-security-policy', 'referrer-policy']

export function parseHeaders(text) {
  const rules = []
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('! ')) {
      current?.removed.push(line.slice(2).trim().toLowerCase())
      continue
    }
    const colon = line.indexOf(':')
    if (line.startsWith('/') || /^https?:\/\//.test(line)) {
      current = { path: line, headers: new Map(), removed: [] }
      rules.push(current)
      continue
    }
    if (colon > 0 && current) {
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      current.headers.set(name, current.headers.has(name) ? `${current.headers.get(name)}, ${value}` : value)
    }
  }
  return rules
}

export function checkHeaders(text) {
  const rules = parseHeaders(text)
  const globalHeaders = new Map()
  for (const rule of rules.filter((r) => r.path === '/*')) {
    for (const [name, value] of rule.headers) globalHeaders.set(name, value)
  }
  const issues = []
  if (!rules.some((r) => r.path === '/*')) {
    issues.push('missing rule "/*" (protections must cover all pages)')
  }

  if ((globalHeaders.get('x-content-type-options') ?? '').toLowerCase() !== 'nosniff') {
    issues.push('missing "X-Content-Type-Options: nosniff" in rule "/*"')
  }

  const framing = (globalHeaders.get('x-frame-options') ?? '').toUpperCase()
  const csp = (globalHeaders.get('content-security-policy') ?? '').toLowerCase()
  if (framing !== 'DENY' && framing !== 'SAMEORIGIN' && !/(^|;)\s*frame-ancestors\s/.test(csp)) {
    issues.push(
      'missing framing protection in rule "/*": "X-Frame-Options: DENY" (or SAMEORIGIN), or Content-Security-Policy with frame-ancestors'
    )
  }

  const referrer = (globalHeaders.get('referrer-policy') ?? '').toLowerCase()
  if (referrer === '') issues.push('missing "Referrer-Policy" in rule "/*"')
  else if (referrer.split(',').some((value) => value.trim() === 'unsafe-url')) {
    issues.push('"Referrer-Policy: unsafe-url" is unsafe; use strict-origin-when-cross-origin')
  }

  for (const rule of rules) {
    for (const removedName of rule.removed) {
      if (PROTECTED.includes(removedName)) issues.push(`rule "${rule.path}" removes header ${removedName}`)
    }
  }
  return issues
}

function main() {
  const directory = process.argv[2]
  if (!directory) {
    console.error('Usage: security-headers.mjs <publish directory>')
    return 2
  }
  const file = join(directory, '_headers')
  if (!existsSync(file)) {
    console.error(`ERROR: ${file} does not exist. Add the three required headers in rule "/*".`)
    return 1
  }
  const issues = checkHeaders(readFileSync(file, 'utf8'))
  if (issues.length > 0) {
    console.error(`ERROR: ${file}`)
    for (const issue of issues) {
      console.error(`  ${issue}`)
      if (process.env.GITHUB_ACTIONS) console.log(`::error file=${file}::${issue}`)
    }
    return 1
  }
  console.log(`OK: ${file} has all three required headers in rule "/*".`)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main()
