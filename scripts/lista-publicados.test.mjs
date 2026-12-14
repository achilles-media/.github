import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { conferir, LIMITE_BYTES, lerWrangler, listarPublicados, motivoProibido } from './lista-publicados.mjs'

let pasta

beforeEach(() => {
  pasta = mkdtempSync(join(tmpdir(), 'publicados-'))
})
afterEach(() => {
  rmSync(pasta, { recursive: true, force: true })
})

function criar(caminho, conteudo = 'x') {
  const destino = join(pasta, caminho)
  mkdirSync(dirname(destino), { recursive: true })
  writeFileSync(destino, conteudo)
}

const caminhos = () => listarPublicados(pasta).map((arquivo) => arquivo.caminho)

test('conteúdo de site é aceito', () => {
  for (const caminho of [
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
    assert.equal(motivoProibido(caminho), null, caminho)
  }
})

test('arquivo de repositório, configuração, ferramenta e original são reprovados', () => {
  for (const caminho of [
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
    assert.notEqual(motivoProibido(caminho), null, caminho)
  }
})

test('sem .assetsignore, tudo o que está na pasta é publicado, menos _headers e _redirects', () => {
  criar('index.html')
  criar('_headers')
  criar('_redirects')
  criar('README.md')
  criar('css/site.css')
  assert.deepEqual(caminhos(), ['README.md', 'css/site.css', 'index.html'])
})

test('o .assetsignore tira arquivos e pastas da lista, com a sintaxe do .gitignore', () => {
  criar('.assetsignore', '# comentário\nREADME.md\nnode_modules/\n*.jsonc\n/tools\n!manter.jsonc\n')
  criar('index.html')
  criar('README.md')
  criar('node_modules/x/index.js')
  criar('wrangler.jsonc')
  criar('manter.jsonc')
  criar('tools/a.py')
  criar('pasta/tools/b.txt')
  assert.deepEqual(caminhos(), ['index.html', 'manter.jsonc', 'pasta/tools/b.txt'])
})

test('README na lista de publicados reprova', () => {
  criar('index.html')
  criar('README.md')
  const problemas = conferir(listarPublicados(pasta))
  assert.equal(problemas.length, 1)
  assert.match(problemas[0], /^README\.md: /)
})

test('arquivo acima de 25 MiB reprova; exatamente 25 MiB passa', () => {
  criar('video/no-limite.mp4')
  truncateSync(join(pasta, 'video/no-limite.mp4'), LIMITE_BYTES)
  assert.deepEqual(conferir(listarPublicados(pasta)), [])
  criar('video/grande.mp4')
  truncateSync(join(pasta, 'video/grande.mp4'), LIMITE_BYTES + 1)
  const problemas = conferir(listarPublicados(pasta))
  assert.equal(problemas.length, 1)
  assert.match(problemas[0], /^video\/grande\.mp4: .*25 MiB/)
})

test('link simbólico reprova', () => {
  criar('index.html')
  symlinkSync(join(pasta, 'index.html'), join(pasta, 'atalho.html'))
  assert.match(conferir(listarPublicados(pasta))[0], /^atalho\.html: link simbólico/)
})

test('lerWrangler aceita comentários e vírgula sobrando, e recusa wrangler.toml', () => {
  criar('wrangler.jsonc', '// comentário\n{ "name": "x", "assets": { "directory": "dist", }, }\n')
  assert.equal(lerWrangler(pasta).config.assets.directory, 'dist')
  rmSync(join(pasta, 'wrangler.jsonc'))
  criar('wrangler.toml', 'name = "x"\n')
  assert.throws(() => lerWrangler(pasta), /wrangler\.jsonc/)
})
