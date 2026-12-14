# setup-builds: prévia por branch do Workers Builds, por script

`scripts/setup-builds.mjs` cria, pela API da Cloudflare, o gatilho de **prévia** de cada Worker da lista: qualquer branch que não seja a `main` roda `npx wrangler versions upload`, que sobe uma versão sem pôr em produção e devolve o link de prévia.

O que o script **não** faz nesta versão:

- **Não cria o gatilho de produção (`main`, `npx wrangler deploy`).** Está bloqueado até liberação do dono. `--trigger production` e `--trigger all` são recusados. Se um Worker já tiver esse gatilho igual ao esperado, o script só o reconhece; não cria nem altera.
- Não altera nem apaga gatilho que já existe.
- Não toca em `veredascafe` nem em `cafeluziania` (fixo no código).

Precisa só de Node 24. Não tem dependência.

Durante o piloto, `production_branch` deve ser `main`. A simulação inclui nomes de Worker pendentes de confirmação. A aplicação recusa o lote inteiro antes de acessar a API se algum nome estiver pendente. Para testar apenas um Worker confirmado, use `--site`.

## A lista de sites

| Arquivo              | O que é                                                     | Onde fica                                                                                         |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `sites.example.json` | modelo com 3 sites fictícios; é o que os testes e o CI usam | no repositório                                                                                    |
| `sites.json`         | a lista real dos Workers                                    | **só no disco**, na raiz do seu checkout; está no `.gitignore` e o CI falha se ele for adicionado |

Sem `--sites-json`, o script lê `sites.json` na raiz do checkout. Para usar outro caminho: `--sites-json /caminho/sites.json`.

Campos de cada site: `repo`, `repo_id` (id numérico do repositório no GitHub), `worker`, `worker_confirmed`, `type` (A a D), `batch`, `root_directory`, `build_command`, `production_command`, `preview_command`. Copie do `sites.example.json`.

O que é recusado antes de qualquer chamada à API:

- comando fora da lista fechada `ALLOWED_COMMANDS` (no começo do script). Comando novo entra ali, por PR;
- `root_directory` que não seja `/` ou um caminho relativo simples, sem `..`;
- `repo_id` não numérico, repositório, Worker ou `repo_id` repetido, `type` ou `batch` inválido, e os dois Workers que nunca são tocados.

## Passo local: conferir a lista real

A lista real não passa pelo CI. Antes de usar (e a cada mudança nela), rode na sua máquina, sem token:

```sh
node scripts/setup-builds.mjs --sites-json sites.json | tee simulation.txt
echo "saída: ${PIPESTATUS[0]}"
tail -n 1 simulation.txt
```

Esperado: saída `0` e a última linha `Resumo: N Workers, N gatilhos no plano. Nenhuma chamada à API.`, com N igual ao número de sites da lista (hoje, 52). Esse passo valida o arquivo inteiro (formato, comandos, pastas, repetidos) e não fala com a Cloudflare.

## Uso

Sem `--apply` é sempre simulação: só lê e mostra o que faria.

```sh
# 1. Plano, sem token: não chama a API.
node scripts/setup-builds.mjs

# 2. Simulação com a conta: lê os gatilhos que existem e mostra o que falta. Não escreve.
export CLOUDFLARE_ACCOUNT_ID=...   # 32 caracteres hexadecimais
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
node scripts/setup-builds.mjs --site aamiagro

# 3. Aplicar em 1 site.
node scripts/setup-builds.mjs --apply --site aamiagro

# 4. Depois, um lote por vez.
node scripts/setup-builds.mjs --batch 1            # simulação do lote
node scripts/setup-builds.mjs --apply --batch 1
```

Opções: `--site a,b`, `--batch N`, `--apply` (exige `--site` ou `--batch`), `--trigger preview` (opcional; é o único tipo), `--skip-verification`, `--sites-json ARQ`, `--help`.

Variáveis de ambiente:

| Variável                                                      | Para quê                                                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                                        | token com Workers Builds (edição) e Workers Scripts (leitura). Sem ele, a simulação mostra só o plano |
| `CLOUDFLARE_ACCOUNT_ID`                                       | id da conta                                                                                           |
| `CLOUDFLARE_BUILD_TOKEN_NAME`                                 | escolhe o token de build, se a conta tiver mais de um                                                 |
| `CLOUDFLARE_BUILD_TOKEN_ID` e `CLOUDFLARE_BUILD_TOKEN_SECRET` | só se a conta não tiver nenhum token de build                                                         |

O token e o segredo de build nunca são gravados nem impressos: o formato dos dois é conferido antes de qualquer chamada (valor com espaço ou quebra de linha é recusado sem ser mostrado) e toda linha de saída troca os dois valores por `***`, inclusive em mensagem de erro.

## Saída

| Código | Significado                                 |
| ------ | ------------------------------------------- |
| 0      | tudo certo                                  |
| 1      | erro; a mensagem diz o que houve            |
| 2      | terminou, mas com pendências (lista no fim) |

Pendências:

- **Worker não existe na conta.** O gatilho só pode ser criado depois da primeira publicação.
- **Gatilho que não bate com a lista.** Se o Worker tem algum gatilho que não é igual ao de prévia nem ao de produção esperados (por exemplo, um feito no painel com `branch_includes: ["*"]`), ou tem dois iguais, o script **não cria nada nesse Worker**. Resolva pelo painel e rode de novo.

"Igual" compara: comando de build, comando de publicação, pasta raiz, branches incluídas e excluídas, caminhos incluídos e excluídos, o repositório (`repo_id`) e a conta do GitHub. Gatilho apagado (`deleted_on`) é ignorado.

## Rodar de novo

Pode rodar quantas vezes quiser: o script lê a conta e só cria o que falta.

Em HTTP 429 e 5xx o script espera e tenta de novo, até 3 vezes (1 s, 2 s e 4 s, ou o que a API pedir em `Retry-After`, com teto de 60 s). A exceção é a criação de gatilho (POST) com 5xx: ali ele para, porque o gatilho pode ter sido criado; rode de novo e ele confere a conta antes de criar.

## Testes

```sh
npx --yes @biomejs/biome@2.6.11 ci --error-on-warnings .
node --test scripts/setup-builds.test.mjs
```

Os testes usam uma API simulada e listas fictícias; nenhum fala com a rede. O CI (`.github/workflows/test-setup-builds.yml`) roda formatação e lint (Biome), os testes, a simulação com `sites.example.json` e o gitleaks em todo o histórico.
