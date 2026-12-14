#!/usr/bin/env node
// Confere se o `_headers` da pasta publicada aplica a todas as páginas (regra
// `/*`) as três proteções básicas:
//   1. X-Content-Type-Options: nosniff
//   2. proteção contra moldura de outro site: X-Frame-Options (DENY ou
//      SAMEORIGIN) ou Content-Security-Policy com frame-ancestors
//   3. Referrer-Policy (qualquer valor que não seja unsafe-url)
// Também reprova uma regra mais específica que remova uma delas (`! Nome`).
//
// Uso: node cabecalhos-seguranca.mjs <pasta publicada>

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROTEGIDOS = ['x-content-type-options', 'x-frame-options', 'content-security-policy', 'referrer-policy']

/** Lê o texto de um `_headers` e devolve [{ caminho, cabecalhos: Map, removidos: [] }]. */
export function lerHeaders(texto) {
  const regras = []
  let atual = null
  for (const bruta of texto.split(/\r?\n/)) {
    const linha = bruta.trim()
    if (linha === '' || linha.startsWith('#')) continue
    if (linha.startsWith('! ')) {
      atual?.removidos.push(linha.slice(2).trim().toLowerCase())
      continue
    }
    const doisPontos = linha.indexOf(':')
    // Linha de caminho: começa com / ou é um endereço completo (https://...).
    if (linha.startsWith('/') || /^https?:\/\//.test(linha)) {
      atual = { caminho: linha, cabecalhos: new Map(), removidos: [] }
      regras.push(atual)
      continue
    }
    if (doisPontos > 0 && atual) {
      const nome = linha.slice(0, doisPontos).trim().toLowerCase()
      const valor = linha.slice(doisPontos + 1).trim()
      // Cabeçalho repetido na mesma regra: a Cloudflare junta os valores com vírgula.
      atual.cabecalhos.set(nome, atual.cabecalhos.has(nome) ? `${atual.cabecalhos.get(nome)}, ${valor}` : valor)
    }
  }
  return regras
}

/** Problemas (texto) de um `_headers`; lista vazia quando está tudo certo. */
export function conferirHeaders(texto) {
  const regras = lerHeaders(texto)
  const geral = new Map()
  for (const regra of regras.filter((r) => r.caminho === '/*')) {
    for (const [nome, valor] of regra.cabecalhos) geral.set(nome, valor)
  }
  const problemas = []
  if (!regras.some((r) => r.caminho === '/*')) {
    problemas.push('falta a regra "/*" (as proteções têm de valer para todas as páginas)')
  }

  if ((geral.get('x-content-type-options') ?? '').toLowerCase() !== 'nosniff') {
    problemas.push('falta "X-Content-Type-Options: nosniff" na regra "/*"')
  }

  const moldura = (geral.get('x-frame-options') ?? '').toUpperCase()
  const csp = (geral.get('content-security-policy') ?? '').toLowerCase()
  if (moldura !== 'DENY' && moldura !== 'SAMEORIGIN' && !/(^|;)\s*frame-ancestors\s/.test(csp)) {
    problemas.push(
      'falta proteção contra moldura na regra "/*": "X-Frame-Options: DENY" (ou SAMEORIGIN), ou Content-Security-Policy com frame-ancestors'
    )
  }

  const referrer = (geral.get('referrer-policy') ?? '').toLowerCase()
  if (referrer === '') problemas.push('falta "Referrer-Policy" na regra "/*"')
  else if (referrer.split(',').some((valor) => valor.trim() === 'unsafe-url')) {
    problemas.push('"Referrer-Policy: unsafe-url" não protege nada; use strict-origin-when-cross-origin')
  }

  for (const regra of regras) {
    for (const removido of regra.removidos) {
      if (PROTEGIDOS.includes(removido)) problemas.push(`a regra "${regra.caminho}" remove o cabeçalho ${removido}`)
    }
  }
  return problemas
}

function principal() {
  const pasta = process.argv[2]
  if (!pasta) {
    console.error('Uso: cabecalhos-seguranca.mjs <pasta publicada>')
    return 2
  }
  const arquivo = join(pasta, '_headers')
  if (!existsSync(arquivo)) {
    console.error(`ERRO: ${arquivo} não existe. Crie-o com as três proteções básicas na regra "/*".`)
    return 1
  }
  const problemas = conferirHeaders(readFileSync(arquivo, 'utf8'))
  if (problemas.length > 0) {
    console.error(`ERRO: ${arquivo}`)
    for (const problema of problemas) {
      console.error(`  ${problema}`)
      if (process.env.GITHUB_ACTIONS) console.log(`::error file=${arquivo}::${problema}`)
    }
    return 1
  }
  console.log(`OK: ${arquivo} tem as três proteções básicas na regra "/*".`)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = principal()
