#!/usr/bin/env node

import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ignore from 'ignore'
import { parse as parseJsonc } from 'jsonc-parser'

export const MAX_BYTES = 25 * 1024 * 1024

const BLOCKED_DIRS = new Set(['node_modules', 'tools', 'originais', 'original', 'originals', '__pycache__'])

const BLOCKED_NAMES = new Set([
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

const BLOCKED_PREFIXES = ['readme', 'license', 'licence', 'changelog', 'tsconfig', 'jsconfig']

const BLOCKED_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.py',
  '.pyc',
  '.sh',
  '.tsx',
  '.sql',
  '.toml',
  '.log',
  '.bak',
  '.orig',
  '.tmp',
  '.swp',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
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

export function blockedReason(path) {
  const parts = path.split('/')
  const name = parts.at(-1).toLowerCase()
  for (const part of parts) {
    if (part.startsWith('.') && part !== '.well-known') return 'hidden file or directory'
  }
  for (const directory of parts.slice(0, -1)) {
    if (BLOCKED_DIRS.has(directory.toLowerCase())) return `directory ${directory}/ is not a site asset`
  }
  if (BLOCKED_NAMES.has(name)) return 'configuration file'
  if (BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix))) return 'repository file'
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  if (BLOCKED_EXTENSIONS.has(extension)) return `extension ${extension} is not a site asset`
  return null
}

function walk(root, directory = root, output = []) {
  for (const entry of readdirSync(directory).sort()) {
    const absolute = join(directory, entry)
    const info = lstatSync(absolute)
    const path = relative(root, absolute).split('\\').join('/')
    if (info.isSymbolicLink()) output.push({ path, bytes: 0, link: true })
    else if (info.isDirectory()) walk(root, absolute, output)
    else if (info.isFile()) output.push({ path, bytes: info.size, link: false })
  }
  return output
}

// Wrangler consumes these control files separately. Apply site exclusions with gitignore semantics.
export function listAssets(absoluteDir) {
  const filterRules = ignore().add(['/.assetsignore', '/_redirects', '/_headers'])
  const ignoreFile = join(absoluteDir, '.assetsignore')
  if (existsSync(ignoreFile)) filterRules.add(readFileSync(ignoreFile, 'utf8').split(/\r?\n/))
  return walk(absoluteDir).filter((file) => !filterRules.ignores(file.path))
}

export function validateAssets(assets) {
  const issues = []
  for (const { path, bytes, link } of assets) {
    if (link) {
      issues.push(`${path}: symbolic link (publish the target file instead)`)
      continue
    }
    const reason = blockedReason(path)
    if (reason) issues.push(`${path}: ${reason}`)
    if (bytes > MAX_BYTES) {
      issues.push(`${path}: ${(bytes / 1024 / 1024).toFixed(1)} MiB, exceeds the 25 MiB file limit`)
    }
  }
  return issues
}

export function readWrangler(siteDir) {
  for (const name of ['wrangler.jsonc', 'wrangler.json']) {
    const file = join(siteDir, name)
    if (!existsSync(file)) continue
    const errors = []
    const config = parseJsonc(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true })
    if (errors.length > 0 || typeof config !== 'object' || config === null) {
      throw new Error(`${name} is not valid JSON`)
    }
    return { file: name, config }
  }
  if (existsSync(join(siteDir, 'wrangler.toml'))) {
    throw new Error('convert wrangler.toml to wrangler.jsonc')
  }
  throw new Error('wrangler.jsonc not found')
}

function main() {
  const { values } = parseArgs({
    options: {
      site: { type: 'string', default: '.' },
      directory: { type: 'string' },
      'pages-only': { type: 'boolean', default: false }
    }
  })
  if (!values.directory) {
    console.error('Usage: list-assets.mjs --site <site directory> --directory <publish directory>')
    return 2
  }
  const siteDir = resolve(values.site)
  const publishDir = resolve(siteDir, values.directory)

  let wrangler
  try {
    wrangler = readWrangler(siteDir)
  } catch (error) {
    console.error(`ERROR: ${error.message}`)
    return 1
  }
  const configuredDir = wrangler.config.assets?.directory
  if (typeof configuredDir !== 'string') {
    console.error(`ERROR: ${wrangler.file} is missing assets.directory`)
    return 1
  }
  if (resolve(siteDir, configuredDir) !== publishDir) {
    console.error(
      `ERROR: ${wrangler.file} publishes "${configuredDir}", but CI uses publish-directory "${values.directory}". Both must match.`
    )
    return 1
  }
  if (!existsSync(publishDir) || !lstatSync(publishDir).isDirectory()) {
    console.error(`ERROR: publish directory "${values.directory}" does not exist`)
    return 1
  }

  const assets = listAssets(publishDir)
  if (values['pages-only']) {
    for (const { path } of assets) {
      if (/\.html?$/.test(path)) console.log(join(publishDir, path))
    }
    return 0
  }
  const issues = validateAssets(assets)
  const total = assets.reduce((sum, file) => sum + file.bytes, 0)
  const pages = assets.filter((file) => file.path.endsWith('.html'))

  console.log(`Assets from "${values.directory}": ${assets.length} (${(total / 1024 / 1024).toFixed(2)} MiB)`)
  for (const { path, bytes } of assets) console.log(`  ${String(bytes).padStart(10)}  ${path}`)

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Published assets (${values.site})`,
      '',
      `${assets.length} files, ${(total / 1024 / 1024).toFixed(2)} MiB. Pages (${pages.length}):`,
      '',
      ...pages.map((file) => `- \`/${file.path}\``),
      ''
    ]
    if (issues.length > 0) lines.push('**Blocked assets:**', '', ...issues.map((p) => `- ${p}`), '')
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  }

  if (assets.length === 0) {
    console.error('ERROR: no assets to publish')
    return 1
  }
  if (issues.length > 0) {
    console.error(`\nERROR: ${issues.length} file(s) cannot be published:`)
    for (const issue of issues) {
      console.error(`  ${issue}`)
      if (process.env.GITHUB_ACTIONS) console.log(`::error::Invalid asset: ${issue}`)
    }
    console.error('\nRemove the file or exclude it in .assetsignore.')
    return 1
  }
  console.log('\nOK: asset list passed.')
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main()
