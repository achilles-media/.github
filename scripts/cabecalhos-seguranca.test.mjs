import assert from 'node:assert/strict'
import { test } from 'node:test'
import { conferirHeaders, lerHeaders } from './cabecalhos-seguranca.mjs'

const COMPLETO = `# cabeçalhos do site
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`

test('as três proteções na regra /* passam', () => {
  assert.deepEqual(conferirHeaders(COMPLETO), [])
})

test('nomes e valores não diferenciam maiúsculas', () => {
  const texto = '/*\n  x-content-type-options: NoSniff\n  x-frame-options: sameorigin\n  referrer-policy: no-referrer\n'
  assert.deepEqual(conferirHeaders(texto), [])
})

test('frame-ancestors na CSP vale como proteção contra moldura', () => {
  const texto = COMPLETO.replace(
    'X-Frame-Options: DENY',
    "Content-Security-Policy: default-src 'self'; frame-ancestors 'none'"
  )
  assert.deepEqual(conferirHeaders(texto), [])
})

test('cada proteção que falta é apontada', () => {
  for (const [linha, esperado] of [
    ['  X-Content-Type-Options: nosniff\n', /X-Content-Type-Options/],
    ['  X-Frame-Options: DENY\n', /moldura/],
    ['  Referrer-Policy: strict-origin-when-cross-origin\n', /Referrer-Policy/]
  ]) {
    const problemas = conferirHeaders(COMPLETO.replace(linha, ''))
    assert.equal(problemas.length, 1, linha)
    assert.match(problemas[0], esperado)
  }
})

test('proteção só numa regra específica não vale', () => {
  const problemas = conferirHeaders(COMPLETO.replace('/*\n', '/pagina.html\n'))
  assert.equal(problemas.length, 4)
  assert.match(problemas[0], /falta a regra "\/\*"/)
})

test('valores que não protegem são reprovados', () => {
  assert.match(conferirHeaders(COMPLETO.replace('nosniff', 'sniff'))[0], /nosniff/)
  assert.match(conferirHeaders(COMPLETO.replace('DENY', 'ALLOWALL'))[0], /moldura/)
  assert.match(conferirHeaders(COMPLETO.replace('strict-origin-when-cross-origin', 'unsafe-url'))[0], /unsafe-url/)
})

test('regra que remove uma proteção é reprovada', () => {
  const problemas = conferirHeaders(`${COMPLETO}/embed/*\n  ! X-Frame-Options\n`)
  assert.deepEqual(problemas, ['a regra "/embed/*" remove o cabeçalho x-frame-options'])
})

test('arquivo vazio aponta as três proteções e a regra', () => {
  assert.equal(conferirHeaders('').length, 4)
})

test('lerHeaders separa as regras e ignora comentários', () => {
  const regras = lerHeaders(COMPLETO)
  assert.deepEqual(
    regras.map((regra) => regra.caminho),
    ['/*', '/assets/*']
  )
  assert.equal(regras[1].cabecalhos.get('cache-control'), 'public, max-age=31536000, immutable')
})
