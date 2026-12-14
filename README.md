# CI padrão dos sites da Achilles Media

Fluxos reutilizáveis do GitHub Actions, um por tipo de site. Cada site leva um
arquivo pequeno que chama o fluxo daqui; uma mudança neste repositório vale para
todos. Os fluxos não usam segredo e não publicam nada.

| Tipo de site | Fluxo | Modelo para copiar |
| --- | --- | --- |
| A (HTML na raiz) e B (pasta `dist` pronta) | `ci-estatico.yml` | [`modelos/ci-estatico.yml`](modelos/ci-estatico.yml) |
| C (Next em Workers) | `ci-next.yml` | [`modelos/ci-next.yml`](modelos/ci-next.yml) |
| D (sistema com Worker e banco) | `ci-sistema.yml` | [`modelos/ci-sistema.yml`](modelos/ci-sistema.yml) |

## Como um site chama o fluxo

Copie o modelo para `.github/workflows/ci.yml` do site. O de site estático:

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  ci:
    uses: Achilles-Media/.github/.github/workflows/ci-estatico.yml@main
    with:
      pasta-publicada: .
```

Entradas do `ci-estatico.yml`:

| Entrada | Para quê | Padrão |
| --- | --- | --- |
| `pasta-publicada` | Pasta que vai ao ar. Tem de ser a mesma de `assets.directory` no `wrangler.jsonc`: `.` no tipo A, `dist` no tipo B | obrigatória |
| `pasta-fonte` | Pasta do código escrito à mão, onde valem lint e formatação (por exemplo `src`) | a própria pasta publicada |
| `comando-build` | Comando que gera a pasta publicada a partir da fonte (por exemplo `python3 src/build.py`). Só onde o build for repetível: o CI roda o comando e reprova se o resultado for diferente do que está no git | não roda |
| `diretorio` | Pasta do site dentro do repositório | `.` |
| `versao-node` | Versão do Node | `22` |

O `ci-next.yml` e o `ci-sistema.yml` não exigem entrada nenhuma. Aceitam
`pasta-publicada` (padrão `.open-next/assets` e `dist`), `comando-build` (padrão
`npx --no-install opennextjs-cloudflare build` e `npm run build`), `diretorio` e
`versao-node`.

O que o site precisa ter:

- `package.json` e `package-lock.json` com o `wrangler` em versão travada;
- `wrangler.jsonc` com `assets.directory`;
- nos sites estáticos, `_headers` na pasta publicada e, quando a pasta publicada
  é a raiz, um `.assetsignore` que tire da publicação o que não é site;
- no tipo C, os scripts `lint` e `typecheck`; no tipo D, `lint`, `format:check`,
  `typecheck` e `test`.

## O que é conferido

Em todos:

| Checagem | Ferramenta |
| --- | --- |
| Segredos em todos os commits | gitleaks |
| Fluxos e ações em `.github` | actionlint e zizmor (sem rede) |
| Dependências com falha conhecida (alta ou crítica) | `npm audit` |
| `wrangler.jsonc` válido | `wrangler deploy --dry-run` (não publica e roda sem login) |
| Lista de arquivos publicados | `scripts/lista-publicados.mjs` |

A lista de publicados segue a regra do Wrangler (tudo o que está na pasta, menos
o que o `.assetsignore` excluir) e reprova: arquivo ou pasta oculta (`.git`,
`.env`), `README`, `LICENSE` e qualquer `.md`, configuração (`package.json`,
`wrangler.jsonc`, `netlify.toml`, `tsconfig`), pastas `node_modules`, `tools` e
`originais`, scripts (`.py`, `.sh`), chaves (`.pem`, `.key`), originais de mídia
(`.psd`, `.ai`, `.tif`), link simbólico e arquivo acima de 25 MiB. A lista das
páginas aparece no resumo da execução.

Só no site estático:

| Checagem | Ferramenta |
| --- | --- |
| Lint de HTML | html-validate |
| Formatação de HTML | Prettier |
| Lint e formatação de CSS, JS e JSON | Biome |
| Links, imagens e âncoras internas | lychee, sem rede |
| `_headers` com as três proteções básicas na regra `/*` | `scripts/cabecalhos-seguranca.mjs` |
| Pasta publicada em dia com a fonte (se `comando-build` for informado) | o próprio comando e `git status` |

As três proteções do `_headers`: `X-Content-Type-Options: nosniff`; proteção
contra moldura (`X-Frame-Options: DENY` ou `SAMEORIGIN`, ou
`Content-Security-Policy` com `frame-ancestors`); e `Referrer-Policy`.

Só entram no lint e na formatação os arquivos que estão no git.

No Next: `npm run lint`, `npm run typecheck` e o build. No sistema:
`npm run lint`, `npm run format:check`, `npm run typecheck`, `npm test` e o build.

## Configurações padrão

Ficam em [`config/`](config). Se o site tiver a sua própria na raiz, vale a do
site (a exceção fica visível no PR do site):

| Ferramenta | Padrão | Arquivo do site que substitui |
| --- | --- | --- |
| Biome | `config/biome.jsonc` | `biome.json` ou `biome.jsonc` |
| html-validate | `config/htmlvalidate.json` | `.htmlvalidate.json` |
| Prettier | `config/prettierrc.json` | `.prettierrc.json` (e `.prettierignore`) |
| lychee | `config/lychee.toml` | `lychee.toml` |
| actionlint | `config/actionlint.yaml` | `.github/actionlint.yaml` |
| zizmor | `config/zizmor.yml` | `.github/zizmor.yml` |

Para corrigir a formatação de um site antes do primeiro PR (em commit separado),
a partir de uma cópia deste repositório com `npm ci` feito:

```sh
cd /caminho/do/site
/caminho/do/.github/node_modules/.bin/prettier --config /caminho/do/.github/config/prettierrc.json --write "**/*.html"
/caminho/do/.github/node_modules/.bin/biome check --write --config-path=/caminho/do/.github/config .
```

## Como mexer neste repositório

```sh
npm ci
scripts/instalar-ferramenta.sh gitleaks actionlint zizmor lychee   # baixa em $TMPDIR/ferramentas-ci; ponha no PATH
npm run lint
npm test
```

- `scripts/`: as checagens (os fluxos só chamam estes scripts) e os testes.
  `casos-reprovados.test.mjs` planta um defeito de cada vez numa cópia dos sites
  de exemplo e exige que a checagem reprove.
- `fixtures/`: um site de exemplo de cada tipo. Nunca são publicados.
- `.github/workflows/autoteste.yml`: roda os testes e chama cada fluxo contra o
  seu site de exemplo, em todo PR e em todo push na main.
- Versões: ações travadas por hash do commit; gitleaks, actionlint, zizmor e
  lychee travados por versão e SHA-256 em `scripts/instalar-ferramenta.sh`;
  Biome, html-validate e Prettier travados no `package-lock.json`.
- Os fluxos usam a sintaxe `$/` do GitHub para achar os scripts: ela resolve
  sempre para este repositório, no mesmo commit do fluxo em execução, mesmo
  quando o fluxo é chamado por outro repositório.
