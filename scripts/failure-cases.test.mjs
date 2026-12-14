import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const central = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const staticCheck = join(central, 'scripts/check-static.sh')
const commonCheck = join(central, 'scripts/check-common.sh')
const list = join(central, 'scripts/list-assets.mjs')
const headers = join(central, 'scripts/security-headers.mjs')

const tempDirs = []
after(() => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
})

function run(command, args, directory) {
  const result = spawnSync(command, args, { cwd: directory, encoding: 'utf8' })
  return { code: result.status, output: `${result.stdout}${result.stderr}` }
}

function git(directory, ...args) {
  const result = run(
    'git',
    ['-c', 'user.name=Teste', '-c', 'user.email=teste@example.com', '-c', 'commit.gpgsign=false', ...args],
    directory
  )
  assert.equal(result.code, 0, result.output)
}

function copyFixture(fixture) {
  const directory = mkdtempSync(join(tmpdir(), `exemplo-${fixture}-`))
  tempDirs.push(directory)
  cpSync(join(central, 'fixtures', fixture), directory, {
    recursive: true,
    filter: (source) => !source.includes('node_modules')
  })
  git(directory, 'init', '--quiet', '--initial-branch=main')
  git(directory, 'add', '--all')
  git(directory, 'commit', '--quiet', '--message=fixture')
  return directory
}

function replaceText(directory, file, fromText, toText) {
  const path = join(directory, file)
  const before = readFileSync(path, 'utf8')
  assert.ok(before.includes(fromText), `${file} does not contain "${fromText}"`)
  writeFileSync(path, before.replace(fromText, toText))
}

function passes(result) {
  assert.equal(result.code, 0, result.output)
}

function fails(result, pattern) {
  assert.notEqual(result.code, 0, `expected a failure:\n${result.output}`)
  assert.match(result.output, pattern)
}

function missing(...tools) {
  const absent = tools.filter((name) => run('which', [name], central).code !== 0)
  if (absent.length === 0) return false
  if (process.env.REQUIRE_TOOLS === '1') throw new Error(`Missing tool: ${absent.join(', ')}`)
  return `Missing tools on PATH - ${absent.join(', ')}`
}

test('Root HTML fixture passes all static checks', { skip: missing('lychee') }, () => {
  const directory = copyFixture('static-root')
  for (const check of ['html', 'format', 'biome', 'links']) passes(run(staticCheck, [check, '.'], directory))
  passes(run('node', [list, '--site', '.', '--directory', '.'], directory))
  passes(run('node', [headers, '.'], directory))
})

test('Reject broken links', { skip: missing('lychee') }, () => {
  const directory = copyFixture('static-root')
  replaceText(directory, 'index.html', 'href="sobre.html"', 'href="pagina-que-nao-existe.html"')
  fails(run(staticCheck, ['links', '.'], directory), /pagina-que-nao-existe\.html/)
})

test('Reject missing images', { skip: missing('lychee') }, () => {
  const directory = copyFixture('static-root')
  rmSync(join(directory, 'img/logo.svg'))
  fails(run(staticCheck, ['links', '.'], directory), /img\/logo\.svg/)
})

test('Reject missing anchors', { skip: missing('lychee') }, () => {
  const directory = copyFixture('static-root')
  replaceText(directory, 'index.html', 'sobre.html#contato', 'sobre.html#sumiu')
  fails(run(staticCheck, ['links', '.'], directory), /sobre\.html#sumiu/)
})

test('Reject published README', () => {
  const directory = copyFixture('static-root')
  replaceText(directory, '.assetsignore', 'README.md\n', '')
  fails(run('node', [list, '--site', '.', '--directory', '.'], directory), /README\.md: repository file/)
})

test('Reject published Wrangler config', () => {
  const directory = copyFixture('static-root')
  replaceText(directory, '.assetsignore', 'wrangler.jsonc\n', '')
  fails(run('node', [list, '--site', '.', '--directory', '.'], directory), /wrangler\.jsonc: configuration file/)
})

test('Reject mismatched asset directories', () => {
  const directory = copyFixture('static-dist')
  fails(run('node', [list, '--site', '.', '--directory', 'src'], directory), /must match/)
})

test('Reject duplicate IDs', () => {
  const directory = copyFixture('static-root')
  replaceText(directory, 'index.html', '<p>Usado', '<p id="titulo">Usado')
  fails(run(staticCheck, ['html', '.'], directory), /no-dup-id/)
})

test('Reject unformatted HTML', () => {
  const directory = copyFixture('static-root')
  replaceText(directory, 'sobre.html', '<h1>Sobre</h1>', '<h1>Sobre\n</h1>')
  fails(run(staticCheck, ['format', '.'], directory), /sobre\.html/)
})

test('Reject unused variables', () => {
  const directory = copyFixture('static-root')
  appendFileSync(join(directory, 'js/site.js'), 'const sobra = 1\n')
  fails(run(staticCheck, ['biome', '.'], directory), /noUnusedVariables/)
})

test('Allow source trees without Biome inputs', () => {
  const directory = copyFixture('static-dist')
  rmSync(join(directory, 'src/css'), { recursive: true })
  passes(run(staticCheck, ['biome', 'src'], directory))
})

test('Reject missing security headers', () => {
  const directory = copyFixture('static-root')
  replaceText(directory, '_headers', '  X-Frame-Options: DENY\n', '')
  fails(run('node', [headers, '.'], directory), /framing/)
})

test('Reject stale build output', () => {
  const directory = copyFixture('static-dist')
  passes(run(commonCheck, ['up-to-date', '.', 'dist', 'python3 tools/build.py'], directory))
  replaceText(directory, 'src/index.html', 'Site de exemplo com fonte', 'Título novo')
  fails(run(commonCheck, ['up-to-date', '.', 'dist', 'python3 tools/build.py'], directory), /is out of date/)
})

test('Scan deleted secrets in history', { skip: missing('gitleaks') }, () => {
  const directory = copyFixture('static-root')
  passes(run(commonCheck, ['secrets', '.'], directory))
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  writeFileSync(join(directory, 'chave.pem'), privateKey)
  git(directory, 'add', '--all')
  git(directory, 'commit', '--quiet', '--message=chave por engano')
  rmSync(join(directory, 'chave.pem'))
  git(directory, 'add', '--all')
  git(directory, 'commit', '--quiet', '--message=apaga a chave')
  fails(run(commonCheck, ['secrets', '.'], directory), /leaks found: 1/)
})

test('Validate workflow templates', { skip: missing('actionlint', 'zizmor') }, () => {
  for (const template of ['ci-static.yml', 'ci-next.yml', 'ci-system.yml']) {
    const directory = copyFixture('static-root')
    mkdirSync(join(directory, '.github/workflows'), { recursive: true })
    cpSync(join(central, 'templates', template), join(directory, '.github/workflows/ci.yml'))
    passes(run(commonCheck, ['workflows', '.'], directory))
  }
})

test('Reject unpinned actions and implicit permissions', {
  skip: missing('actionlint', 'zizmor')
}, () => {
  const directory = copyFixture('static-root')
  mkdirSync(join(directory, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(directory, '.github/workflows/ci.yml'),
    [
      'name: CI',
      'on:',
      '  push:',
      'jobs:',
      '  ci:',
      '    runs-on: ubuntu-24.04',
      '    steps:',
      '      - uses: actions/checkout@v4',
      ''
    ].join('\n')
  )
  const result = run(commonCheck, ['workflows', '.'], directory)
  fails(result, /unpinned-uses/)
  assert.match(result.output, /excessive-permissions/)
})
