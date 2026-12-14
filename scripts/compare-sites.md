# compare-sites

Compara dois endereços do mesmo site, arquivo por arquivo: a prévia (o link que aparece no PR) e o site atual. Mostra o que é igual, o que difere e o que falta em cada lado. É o passo 1 do roteiro de teste de cada site.

Precisa só do Node 20 ou mais novo. Não instala nada.

## Como usar

No branch do piloto, com o repositório baixado (prévia primeiro):

```sh
node scripts/compare-sites.mjs https://PREVIA.workers.dev https://SITE-ATUAL.com.br
```

A última linha diz o resultado: `TUDO IGUAL`, `HÁ DIFERENÇA` ou `CONFERÊNCIA INCOMPLETA`. Cole a saída no PR do site.

Os endereços podem ser `https://` ou `http://`. Se a prévia pedir usuário e senha, escreva no endereço (`https://usuario:senha@PREVIA...`): eles vão no cabeçalho da requisição e não aparecem no relatório.

## O que ela faz

1. Descobre os arquivos: começa na página inicial dos dois lados e segue os links internos (páginas, imagens, estilos, scripts, fontes citadas no CSS). Confere também `robots.txt`, `sitemap.xml` e `favicon.ico`, que ninguém cita mas navegador e buscador pedem. Com `--list`, soma a lista de arquivos publicados gerada pelo CI, que pega também o que não tem link. O endereço com `?` conta inteiro: `/lista?p=1` e `/lista?p=2` são conferidos em separado.
2. Busca cada arquivo nos dois endereços, seguindo redirecionamento dentro do próprio site.
3. Compara a resposta (o código HTTP) e o conteúdo (SHA-256).

| Grupo | O que quer dizer | Conta como diferença |
| --- | --- | --- |
| Diferentes | conteúdo ou resposta diferente; em arquivo de texto, mostra a primeira linha que mudou | sim |
| Faltam na prévia | o site atual tem, a prévia não (404 ou 410) | sim |
| Faltam no site atual | a prévia tem, o site atual não | sim |
| Não deu para conferir | tempo esgotado, erro de rede, erro do servidor (500 em diante) ou requisições demais (429), mesmo que só num lado e depois de tentar de novo | conferência incompleta |
| Ausentes nos dois | citado ou listado, mas nenhum dos dois tem (link quebrado nos dois, por exemplo) | não |
| Iguais | mesma resposta e mesmo conteúdo | não |

A conferência também fica incompleta, com aviso, quando: a página inicial não existe em nenhum dos dois endereços; nenhum arquivo da lista existe em nenhum dos dois; uma página ou estilo passa de 2 MB (o conteúdo é comparado, mas os links de dentro não são seguidos); ou o teto de arquivos é atingido. Nesses casos não dá para dizer "tudo igual".

Redirecionamento diferente com o mesmo conteúdo no fim (a Cloudflare manda `/sobre.html` para `/sobre`, o Netlify responde direto) e tipo de conteúdo diferente aparecem como observação. Com `--strict`, contam como diferença. O mesmo vale para a página de erro (o que cada lado mostra para um endereço que não existe): se o conteúdo for diferente, sai um aviso; com `--strict`, conta como diferença.

## Opções

| Opção | Para quê |
| --- | --- |
| `--list <arquivo>` | lista de arquivos publicados gerada pelo CI. Aceita um arquivo ou um endereço `http(s)://` (até 10 MB). Formato na seção abaixo |
| `--no-crawl` | confere só a lista e a página inicial |
| `--json` | imprime o resultado em JSON no lugar do texto |
| `--save-json <arquivo>` | além do texto, grava o JSON nesse arquivo |
| `--strict` | redirecionamento, tipo de conteúdo ou página de erro diferente também conta |
| `--concurrency <n>` | requisições simultâneas em cada site (padrão 4) |
| `--timeout <seg>` | tempo máximo por requisição, em segundos; aceita fração, como `0.5` (padrão 60) |
| `--max-files <n>` | teto de arquivos conferidos (padrão 5000) |
| `--help`, `-h` | mostra a ajuda |

Código de saída: `0` tudo igual; `1` há diferença ou arquivo faltando; `2` erro de uso ou conferência incompleta. Havendo diferença e também algo sem conferir, sai `1`.

### Formato da lista

- Texto: um caminho por linha, relativo à raiz do site (`css/site.css`). Linha vazia e linha começada por `#` são ignoradas.
- JSON: uma lista de caminhos (`["index.html", "css/site.css"]`); ou uma lista de objetos com o caminho em `caminho`, `path`, `arquivo`, `file`, `nome` ou `name`; ou um objeto com a lista em `arquivos`, `files`, `publicados` ou `assets`.
- Caminho com `..` que sairia do endereço informado é recusado.

## Limites

- Sem a lista, só acha o que tem link no HTML ou no CSS. Arquivo carregado por JavaScript, ou sem link nenhum, só entra pela `--list`.
- A lista descreve a prévia. Arquivo que só o site atual tem é achado pelo rastreio do site atual, e só se alguma página dele tiver link para o arquivo.
- Compara o que o servidor entrega, byte a byte. Se um dos lados alterar o HTML na entrega (por exemplo, a proteção de e-mail da Cloudflare num domínio com proxy), a página aparece como diferente; a primeira linha diferente mostra o motivo.
- Site que responde 200 para endereço inexistente: arquivo faltando aparece como "diferente", com uma observação dizendo que provavelmente falta. A ferramenta avisa quando o site é assim.
- Segue links de `href`, `src`, `srcset`, `poster`, `data-src`, `xlink:href`, `url(...)` e `@import`. Não segue `<meta http-equiv="refresh">`, `og:image` nem `image-set()`, e não distingue link dentro de comentário ou de texto de script (esse aparece em "ausentes nos dois", sem contar como diferença).
- O destino de um redirecionamento é buscado e comparado, mas não entra sozinho na lista de arquivos conferidos.
- A lista só aceita caminho de arquivo: endereço completo ou caminho com `?` numa linha da lista é lido como nome de arquivo.
- Prévia e site atual no mesmo domínio, um dentro da pasta do outro (`/` e `/v2/`), confundem o rastreio. Use domínios diferentes.
- Não abre o site num navegador. Aparência, celular e cliques continuam no roteiro.

## Testes

```sh
node --test scripts/compare-sites.test.mjs
```

Sobem dois servidores HTTP locais e conferem: dois endereços iguais dão tudo igual e saída 0; um arquivo alterado é apontado e a saída é 1; um arquivo faltando é apontado no lado certo. Cobrem também cada opção da linha de comando e os casos de conferência incompleta.

O lint usa o Biome, com versão e hash travados no `package-lock.json`:

```sh
npm ci --ignore-scripts && npx biome ci
```
