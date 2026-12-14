import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { blockedReason, listAssets, MAX_BYTES, readWrangler, validateAssets } from './list-assets.mjs'

let directory

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'publicados-'))
})
afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

function create(path, content = 'x') {
  const destination = join(directory, path)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, content)
}

const paths = () => listAssets(directory).map((file) => file.path)

test('Accept web assets', () => {
  for (const path of [
    'index.html',
    'css/site.css',
    'js/app.js',
    'img/foto.webp',
    'video/abertura.mp4',
    'fonts/inter.woff2',
    'robots.txt',
    'sitemap.xml',
    'site.webmanifest',
    'manifest.json',
    '.well-known/security.txt',
    'docs/catalogo.pdf',
    'scripts/menu.js'
  ]) {
    assert.equal(blockedReason(path), null, path)
  }
})

test('Reject project metadata and source files', () => {
  for (const path of [
    'README',
    'README.md',
    'readme.txt',
    'LICENSE',
    'CHANGELOG.md',
    'docs/notas.md',
    '.git/config',
    '.github/workflows/ci.yml',
    '.env',
    '.gitignore',
    '.DS_Store',
    'img/.DS_Store',
    'package.json',
    'package-lock.json',
    'wrangler.jsonc',
    'wrangler.toml',
    'netlify.toml',
    'tsconfig.json',
    'biome.jsonc',
    'node_modules/x/index.js',
    'tools/otimizar.py',
    'tools/logo.png',
    'originais/foto.jpg',
    'src/build.py',
    'deploy.sh',
    'img/banner.psd',
    'img/logo.ai',
    'chave.pem',
    'banco.sql',
    '_worker.js'
  ]) {
    assert.notEqual(blockedReason(path), null, path)
  }
})

test('Exclude control files by default', () => {
  create('index.html')
  create('_headers')
  create('_redirects')
  create('README.md')
  create('css/site.css')
  assert.deepEqual(paths(), ['README.md', 'css/site.css', 'index.html'])
})

test('Honor .assetsignore patterns', () => {
  create('.assetsignore', '# comment\nREADME.md\nnode_modules/\n*.jsonc\n/tools\n!manter.jsonc\n')
  create('index.html')
  create('README.md')
  create('node_modules/x/index.js')
  create('wrangler.jsonc')
  create('manter.jsonc')
  create('tools/a.py')
  create('directory/tools/b.txt')
  assert.deepEqual(paths(), ['directory/tools/b.txt', 'index.html', 'manter.jsonc'])
})

test('Reject published README', () => {
  create('index.html')
  create('README.md')
  const issues = validateAssets(listAssets(directory))
  assert.equal(issues.length, 1)
  assert.match(issues[0], /^README\.md: /)
})

test('Enforce the 25 MiB boundary', () => {
  create('video/no-limite.mp4')
  truncateSync(join(directory, 'video/no-limite.mp4'), MAX_BYTES)
  assert.deepEqual(validateAssets(listAssets(directory)), [])
  create('video/grande.mp4')
  truncateSync(join(directory, 'video/grande.mp4'), MAX_BYTES + 1)
  const issues = validateAssets(listAssets(directory))
  assert.equal(issues.length, 1)
  assert.match(issues[0], /^video\/grande\.mp4: .*25 MiB/)
})

test('Reject symbolic links', () => {
  create('index.html')
  symlinkSync(join(directory, 'index.html'), join(directory, 'atalho.html'))
  assert.match(validateAssets(listAssets(directory))[0], /^atalho\.html: symbolic link/)
})

test('Parse JSONC and reject TOML', () => {
  create('wrangler.jsonc', '// comment\n{ "name": "x", "assets": { "directory": "dist", }, }\n')
  assert.equal(readWrangler(directory).config.assets.directory, 'dist')
  rmSync(join(directory, 'wrangler.jsonc'))
  create('wrangler.toml', 'name = "x"\n')
  assert.throws(() => readWrangler(directory), /wrangler\.jsonc/)
})
