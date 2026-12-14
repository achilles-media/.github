// Roda as checagens de verdade (as mesmas chamadas pelos fluxos) contra cópias
// dos sites de exemplo: a cópia intacta tem de passar e cada defeito plantado
// tem de reprovar. Precisa de gitleaks, actionlint, zizmor e lychee no PATH
// (scripts/instalar-ferramenta.sh); sem eles os testes são pulados, a não ser
// com EXIGIR_FERRAMENTAS=1, que é como o CI roda.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const central = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const estatico = join(central, 'scripts/checar-estatico.sh')
const comum = join(central, 'scripts/checar-comum.sh')
const lista = join(central, 'scripts/lista-publicados.mjs')
const cabecalhos = join(central, 'scripts/cabecalhos-seguranca.mjs')

const temporarias = []
after(() => {
  for (const pasta of temporarias) rmSync(pasta, { recursive: true, force: true })
})

function rodar(comando, argumentos, pasta) {
  const resultado = spawnSync(comando, argumentos, { cwd: pasta, encoding: 'utf8' })
  return { codigo: resultado.status, saida: `${resultado.stdout}${resultado.stderr}` }
}

function git(pasta, ...argumentos) {
  const resultado = rodar(
    'git',
    ['-c', 'user.name=Teste', '-c', 'user.email=teste@example.com', '-c', 'commit.gpgsign=false', ...argumentos],
    pasta
  )
  assert.equal(resultado.codigo, 0, resultado.saida)
}

/** Cópia de um site de exemplo num repositório git novo, com tudo no primeiro commit. */
function copiar(exemplo) {
  const pasta = mkdtempSync(join(tmpdir(), `exemplo-${exemplo}-`))
  temporarias.push(pasta)
  cpSync(join(central, 'fixtures', exemplo), pasta, {
    recursive: true,
    filter: (origem) => !origem.includes('node_modules')
  })
  git(pasta, 'init', '--quiet', '--initial-branch=main')
  git(pasta, 'add', '--all')
  git(pasta, 'commit', '--quiet', '--message=exemplo')
  return pasta
}

function trocar(pasta, arquivo, de, para) {
  const caminho = join(pasta, arquivo)
  const antes = readFileSync(caminho, 'utf8')
  assert.ok(antes.includes(de), `${arquivo} não contém "${de}"`)
  writeFileSync(caminho, antes.replace(de, para))
}

function passa(resultado) {
  assert.equal(resultado.codigo, 0, resultado.saida)
}

function reprova(resultado, padrao) {
  assert.notEqual(resultado.codigo, 0, `devia ter reprovado:\n${resultado.saida}`)
  assert.match(resultado.saida, padrao)
}

function faltam(...ferramentas) {
  const ausentes = ferramentas.filter((nome) => rodar('which', [nome], central).codigo !== 0)
  if (ausentes.length === 0) return false
  if (process.env.EXIGIR_FERRAMENTAS === '1') throw new Error(`Ferramenta ausente: ${ausentes.join(', ')}`)
  return `sem ${ausentes.join(', ')} no PATH`
}

test('exemplo tipo A intacto passa em todas as checagens estáticas', { skip: faltam('lychee') }, () => {
  const pasta = copiar('estatico-raiz')
  for (const checagem of ['html', 'formato', 'biome', 'links']) passa(rodar(estatico, [checagem, '.'], pasta))
  passa(rodar('node', [lista, '--site', '.', '--pasta', '.'], pasta))
  passa(rodar('node', [cabecalhos, '.'], pasta))
})

test('link interno quebrado reprova', { skip: faltam('lychee') }, () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, 'index.html', 'href="sobre.html"', 'href="pagina-que-nao-existe.html"')
  reprova(rodar(estatico, ['links', '.'], pasta), /pagina-que-nao-existe\.html/)
})

test('imagem que falta reprova', { skip: faltam('lychee') }, () => {
  const pasta = copiar('estatico-raiz')
  rmSync(join(pasta, 'img/logo.svg'))
  reprova(rodar(estatico, ['links', '.'], pasta), /img\/logo\.svg/)
})

test('âncora que não existe na página de destino reprova', { skip: faltam('lychee') }, () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, 'index.html', 'sobre.html#contato', 'sobre.html#sumiu')
  reprova(rodar(estatico, ['links', '.'], pasta), /sobre\.html#sumiu/)
})

test('README na lista de publicados reprova', () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, '.assetsignore', 'README.md\n', '')
  reprova(rodar('node', [lista, '--site', '.', '--pasta', '.'], pasta), /README\.md: arquivo de repositório/)
})

test('wrangler.jsonc na lista de publicados reprova', () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, '.assetsignore', 'wrangler.jsonc\n', '')
  reprova(rodar('node', [lista, '--site', '.', '--pasta', '.'], pasta), /wrangler\.jsonc: arquivo de configuração/)
})

test('pasta publicada diferente da do wrangler.jsonc reprova', () => {
  const pasta = copiar('estatico-dist')
  reprova(rodar('node', [lista, '--site', '.', '--pasta', 'src'], pasta), /têm de ser a mesma pasta/)
})

test('id repetido reprova no lint de HTML', () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, 'index.html', '<p>Usado', '<p id="titulo">Usado')
  reprova(rodar(estatico, ['html', '.'], pasta), /no-dup-id/)
})

test('HTML fora do padrão reprova na formatação', () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, 'sobre.html', '<h1>Sobre</h1>', '<h1>Sobre\n</h1>')
  reprova(rodar(estatico, ['formato', '.'], pasta), /sobre\.html/)
})

test('variável não usada reprova no Biome', () => {
  const pasta = copiar('estatico-raiz')
  appendFileSync(join(pasta, 'js/site.js'), 'const sobra = 1\n')
  reprova(rodar(estatico, ['biome', '.'], pasta), /noUnusedVariables/)
})

test('fonte sem nenhum CSS, JS ou JSON passa no Biome', () => {
  const pasta = copiar('estatico-dist')
  rmSync(join(pasta, 'src/css'), { recursive: true })
  passa(rodar(estatico, ['biome', 'src'], pasta))
})

test('_headers sem uma das proteções reprova', () => {
  const pasta = copiar('estatico-raiz')
  trocar(pasta, '_headers', '  X-Frame-Options: DENY\n', '')
  reprova(rodar('node', [cabecalhos, '.'], pasta), /moldura/)
})

test('dist em dia com a fonte passa; fonte alterada sem gerar o dist reprova', () => {
  const pasta = copiar('estatico-dist')
  passa(rodar(comum, ['em-dia', '.', 'dist', 'python3 tools/build.py'], pasta))
  trocar(pasta, 'src/index.html', 'Site de exemplo com fonte', 'Título novo')
  reprova(rodar(comum, ['em-dia', '.', 'dist', 'python3 tools/build.py'], pasta), /não está em dia com a fonte/)
})

test('chave em commit antigo reprova na busca de segredos, mesmo apagada depois', { skip: faltam('gitleaks') }, () => {
  const pasta = copiar('estatico-raiz')
  passa(rodar(comum, ['segredos', '.'], pasta))
  // Chave gerada na hora, só para este teste: nenhum segredo, nem falso, fica no repositório.
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  writeFileSync(join(pasta, 'chave.pem'), privateKey)
  git(pasta, 'add', '--all')
  git(pasta, 'commit', '--quiet', '--message=chave por engano')
  rmSync(join(pasta, 'chave.pem'))
  git(pasta, 'add', '--all')
  git(pasta, 'commit', '--quiet', '--message=apaga a chave')
  reprova(rodar(comum, ['segredos', '.'], pasta), /leaks found: 1/)
})

test('os modelos de fluxo dos sites passam no actionlint e no zizmor', { skip: faltam('actionlint', 'zizmor') }, () => {
  for (const modelo of ['ci-estatico.yml', 'ci-next.yml', 'ci-sistema.yml']) {
    const pasta = copiar('estatico-raiz')
    mkdirSync(join(pasta, '.github/workflows'), { recursive: true })
    cpSync(join(central, 'modelos', modelo), join(pasta, '.github/workflows/ci.yml'))
    passa(rodar(comum, ['fluxos', '.'], pasta))
  }
})

test('ação sem hash e fluxo sem permissões reprovam no lint dos fluxos', {
  skip: faltam('actionlint', 'zizmor')
}, () => {
  const pasta = copiar('estatico-raiz')
  mkdirSync(join(pasta, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(pasta, '.github/workflows/ci.yml'),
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
  const resultado = rodar(comum, ['fluxos', '.'], pasta)
  reprova(resultado, /unpinned-uses/)
  assert.match(resultado.saida, /excessive-permissions/)
})
