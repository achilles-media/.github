# comparar-sites

Compara dois endereços do mesmo site, arquivo por arquivo: a prévia (o link que aparece no PR) e o site atual. Mostra o que é igual, o que difere e o que falta em cada lado. É o passo 1 do roteiro de teste de cada site.

Precisa só do Node 20 ou mais novo. Não instala nada.

## Como usar

Um comando, sem baixar o repositório (troque os dois endereços; primeiro a prévia, depois o site atual):

```sh
curl -fsSL https://raw.githubusercontent.com/Achilles-Media/.github/main/scripts/comparar-sites.mjs | node --input-type=module - https://PREVIA.workers.dev https://SITE-ATUAL.com.br
```

Ou, com o repositório baixado:

```sh
node scripts/comparar-sites.mjs https://PREVIA.workers.dev https://SITE-ATUAL.com.br
```

A última linha diz o resultado: `TUDO IGUAL`, `HÁ DIFERENÇA` ou `CONFERÊNCIA INCOMPLETA`. Cole a saída no PR do site.

## O que ela faz

1. Descobre os arquivos: começa na página inicial dos dois lados e segue os links internos (páginas, imagens, estilos, scripts, fontes citadas no CSS). Com `--lista`, soma a lista de arquivos publicados gerada pelo CI, que pega também o que não tem link.
2. Busca cada arquivo nos dois endereços, seguindo redirecionamento dentro do próprio site.
3. Compara a resposta (o código HTTP) e o conteúdo (SHA-256).

| Grupo | O que quer dizer | Conta como diferença |
| --- | --- | --- |
| Diferentes | conteúdo ou resposta diferente; em arquivo de texto, mostra a primeira linha que mudou | sim |
| Faltam na prévia | o site atual tem, a prévia não (404) | sim |
| Faltam no site atual | a prévia tem, o site atual não | sim |
| Não deu para conferir | tempo esgotado, erro de rede ou erro do servidor | conferência incompleta |
| Ausentes nos dois | citado ou listado, mas nenhum dos dois tem (link quebrado nos dois, por exemplo) | não |
| Iguais | mesma resposta e mesmo conteúdo | não |

Redirecionamento diferente com o mesmo conteúdo no fim (a Cloudflare manda `/sobre.html` para `/sobre`, o Netlify responde direto) e tipo de conteúdo diferente aparecem como observação. Com `--estrito`, contam como diferença.

## Opções

| Opção | Para quê |
| --- | --- |
| `--lista <arquivo>` | lista de arquivos publicados gerada pelo CI: um caminho por linha, ou JSON (lista de caminhos, ou objeto com a lista em `arquivos`). Aceita também um endereço `https://` |
| `--sem-rastreio` | confere só a lista e a página inicial |
| `--json` | imprime o resultado em JSON no lugar do texto |
| `--salvar-json <arquivo>` | além do texto, grava o JSON nesse arquivo |
| `--estrito` | redirecionamento ou tipo de conteúdo diferente também conta |
| `--concorrencia <n>` | requisições simultâneas em cada site (padrão 4) |
| `--tempo-limite <seg>` | tempo máximo por requisição (padrão 60) |
| `--max-arquivos <n>` | teto de arquivos conferidos (padrão 5000) |

Código de saída: `0` tudo igual; `1` há diferença ou arquivo faltando; `2` erro de uso ou conferência incompleta.

## Limites

- Sem a lista, só acha o que tem link no HTML ou no CSS. Arquivo carregado por JavaScript, ou sem link nenhum, só entra pela `--lista`.
- A lista descreve a prévia. Arquivo que só o site atual tem é achado pelo rastreio do site atual, e só se alguma página dele tiver link para o arquivo.
- Compara o que o servidor entrega, byte a byte. Se um dos lados alterar o HTML na entrega (por exemplo, a proteção de e-mail da Cloudflare num domínio com proxy), a página aparece como diferente; a primeira linha diferente mostra o motivo.
- Site que responde 200 para endereço inexistente: arquivo faltando aparece como "diferente", com uma observação dizendo que provavelmente falta. A ferramenta avisa quando o site é assim.
- Não abre o site num navegador. Aparência, celular e cliques continuam no roteiro.

## Testes

```sh
node --test scripts/comparar-sites.test.mjs
```

Sobem dois servidores HTTP locais e conferem: dois endereços iguais dão tudo igual e saída 0; um arquivo alterado é apontado e a saída é 1; um arquivo faltando é apontado no lado certo.
