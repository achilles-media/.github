#!/usr/bin/env node
// Lista os arquivos que o `wrangler deploy` publicaria e reprova o que não
// pode ir ao ar: arquivo de repositório, configuração, ferramenta, original de
// mídia e arquivo acima de 25 MiB (limite da Cloudflare por arquivo).
//
// A lista segue a mesma regra do Wrangler: tudo o que está na pasta de assets,
// menos `.assetsignore`, `_headers`, `_redirects` e o que o `.assetsignore`
// excluir (sintaxe de .gitignore, mesma biblioteca que o Wrangler usa).
//
// Uso: node lista-publicados.mjs --site <pasta do site> --pasta <pasta publicada> [--so-paginas]

import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ignore from 'ignore'
import { parse as parseJsonc } from 'jsonc-parser'

export const LIMITE_BYTES = 25 * 1024 * 1024

// Pastas que nunca são conteúdo de site, em qualquer nível.
const PASTAS_PROIBIDAS = new Set(['node_modules', 'tools', 'originais', 'original', 'originals', '__pycache__'])

// Nomes exatos (sem diferenciar maiúsculas) de arquivos de configuração e de repositório.
const NOMES_PROIBIDOS = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  'netlify.toml',
  'vercel.json',
  'biome.json',
  'biome.jsonc',
  'lychee.toml',
  'makefile',
  'dockerfile',
  'thumbs.db',
  '_worker.js',
  '_routes.json'
])

// Começo do nome: README, LICENSE e parecidos, com ou sem extensão.
const PREFIXOS_PROIBIDOS = ['readme', 'license', 'licence', 'changelog', 'tsconfig', 'jsconfig']

const EXTENSOES_PROIBIDAS = new Set([
  // documentação e anotações
  '.md',
  '.markdown',
  // código e scripts de build
  '.py',
  '.pyc',
  '.sh',
  '.tsx',
  '.sql',
  '.toml',
  // sobras
  '.log',
  '.bak',
  '.orig',
  '.tmp',
  '.swp',
  // chaves
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  // originais de mídia
  '.psd',
  '.psb',
  '.ai',
  '.indd',
  '.sketch',
  '.fig',
  '.xcf',
  '.afdesign',
  '.afphoto',
  '.prproj',
  '.aep',
  '.raw',
  '.cr2',
  '.nef',
  '.dng',
  '.heic',
  '.tif',
  '.tiff'
])

/** Devolve o motivo pelo qual o caminho não pode ser publicado, ou null. */
export function motivoProibido(caminho) {
  const partes = caminho.split('/')
  const nome = partes.at(-1).toLowerCase()
  for (const parte of partes) {
    // Arquivo ou pasta oculta (.git, .env, .github, .DS_Store). Só `.well-known` é conteúdo.
    if (parte.startsWith('.') && parte !== '.well-known') return 'arquivo ou pasta oculta'
  }
  for (const pasta of partes.slice(0, -1)) {
    if (PASTAS_PROIBIDAS.has(pasta.toLowerCase())) return `pasta ${pasta}/ não é conteúdo do site`
  }
  if (NOMES_PROIBIDOS.has(nome)) return 'arquivo de configuração'
  if (PREFIXOS_PROIBIDOS.some((prefixo) => nome.startsWith(prefixo))) return 'arquivo de repositório'
  const ponto = nome.lastIndexOf('.')
  const extensao = ponto > 0 ? nome.slice(ponto) : ''
  if (EXTENSOES_PROIBIDAS.has(extensao)) return `extensão ${extensao} não é conteúdo do site`
  return null
}

function percorrer(raiz, pasta = raiz, saida = []) {
  for (const entrada of readdirSync(pasta).sort()) {
    const absoluto = join(pasta, entrada)
    const info = lstatSync(absoluto)
    const caminho = relative(raiz, absoluto).split('\\').join('/')
    if (info.isSymbolicLink()) saida.push({ caminho, bytes: 0, link: true })
    else if (info.isDirectory()) percorrer(raiz, absoluto, saida)
    else if (info.isFile()) saida.push({ caminho, bytes: info.size, link: false })
  }
  return saida
}

/** Arquivos que o Wrangler publicaria a partir de `pastaAbsoluta`. */
export function listarPublicados(pastaAbsoluta) {
  const filtro = ignore().add(['/.assetsignore', '/_redirects', '/_headers'])
  const arquivoIgnore = join(pastaAbsoluta, '.assetsignore')
  if (existsSync(arquivoIgnore)) filtro.add(readFileSync(arquivoIgnore, 'utf8').split(/\r?\n/))
  return percorrer(pastaAbsoluta).filter((arquivo) => !filtro.ignores(arquivo.caminho))
}

/** Problemas (texto) de uma lista de publicados. */
export function conferir(publicados) {
  const problemas = []
  for (const { caminho, bytes, link } of publicados) {
    if (link) {
      problemas.push(`${caminho}: link simbólico (publique o arquivo de verdade)`)
      continue
    }
    const motivo = motivoProibido(caminho)
    if (motivo) problemas.push(`${caminho}: ${motivo}`)
    if (bytes > LIMITE_BYTES) {
      problemas.push(`${caminho}: ${(bytes / 1024 / 1024).toFixed(1)} MiB, acima do limite de 25 MiB por arquivo`)
    }
  }
  return problemas
}

/** Lê o wrangler.jsonc (ou .json) do site e devolve { arquivo, config }. */
export function lerWrangler(pastaSite) {
  for (const nome of ['wrangler.jsonc', 'wrangler.json']) {
    const arquivo = join(pastaSite, nome)
    if (!existsSync(arquivo)) continue
    const erros = []
    const config = parseJsonc(readFileSync(arquivo, 'utf8'), erros, { allowTrailingComma: true })
    if (erros.length > 0 || typeof config !== 'object' || config === null) {
      throw new Error(`${nome} não é um JSON válido`)
    }
    return { arquivo: nome, config }
  }
  if (existsSync(join(pastaSite, 'wrangler.toml'))) {
    throw new Error('o padrão é wrangler.jsonc; converta o wrangler.toml')
  }
  throw new Error('wrangler.jsonc não encontrado')
}

function principal() {
  const { values } = parseArgs({
    options: {
      site: { type: 'string', default: '.' },
      pasta: { type: 'string' },
      // Só imprime o caminho das páginas HTML publicadas (para a checagem de links).
      'so-paginas': { type: 'boolean', default: false }
    }
  })
  if (!values.pasta) {
    console.error('Uso: lista-publicados.mjs --site <pasta do site> --pasta <pasta publicada>')
    return 2
  }
  const pastaSite = resolve(values.site)
  const pastaPublicada = resolve(pastaSite, values.pasta)

  let wrangler
  try {
    wrangler = lerWrangler(pastaSite)
  } catch (erro) {
    console.error(`ERRO: ${erro.message}`)
    return 1
  }
  const declarada = wrangler.config.assets?.directory
  if (typeof declarada !== 'string') {
    console.error(`ERRO: ${wrangler.arquivo} não tem assets.directory`)
    return 1
  }
  if (resolve(pastaSite, declarada) !== pastaPublicada) {
    console.error(
      `ERRO: o ${wrangler.arquivo} publica "${declarada}", mas o CI foi chamado com pasta-publicada "${values.pasta}". As duas têm de ser a mesma pasta.`
    )
    return 1
  }
  if (!existsSync(pastaPublicada) || !lstatSync(pastaPublicada).isDirectory()) {
    console.error(`ERRO: a pasta publicada "${values.pasta}" não existe`)
    return 1
  }

  const publicados = listarPublicados(pastaPublicada)
  if (values['so-paginas']) {
    for (const { caminho } of publicados) {
      if (/\.html?$/.test(caminho)) console.log(join(pastaPublicada, caminho))
    }
    return 0
  }
  const problemas = conferir(publicados)
  const total = publicados.reduce((soma, arquivo) => soma + arquivo.bytes, 0)
  const paginas = publicados.filter((arquivo) => arquivo.caminho.endsWith('.html'))

  console.log(
    `Arquivos publicados de "${values.pasta}": ${publicados.length} (${(total / 1024 / 1024).toFixed(2)} MiB)`
  )
  for (const { caminho, bytes } of publicados) console.log(`  ${String(bytes).padStart(10)}  ${caminho}`)

  if (process.env.GITHUB_STEP_SUMMARY) {
    const linhas = [
      `### Arquivos publicados (${values.site})`,
      '',
      `${publicados.length} arquivos, ${(total / 1024 / 1024).toFixed(2)} MiB. Páginas (${paginas.length}):`,
      '',
      ...paginas.map((arquivo) => `- \`/${arquivo.caminho}\``),
      ''
    ]
    if (problemas.length > 0) linhas.push('**Não podem ir ao ar:**', '', ...problemas.map((p) => `- ${p}`), '')
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${linhas.join('\n')}\n`)
  }

  if (publicados.length === 0) {
    console.error('ERRO: nenhum arquivo seria publicado')
    return 1
  }
  if (problemas.length > 0) {
    console.error(`\nERRO: ${problemas.length} arquivo(s) não podem ir ao ar:`)
    for (const problema of problemas) {
      console.error(`  ${problema}`)
      if (process.env.GITHUB_ACTIONS) console.log(`::error::Publicado indevido: ${problema}`)
    }
    console.error('\nTire o arquivo da pasta publicada ou inclua-o no .assetsignore dela.')
    return 1
  }
  console.log('\nOK: nada indevido na lista de publicados.')
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = principal()
