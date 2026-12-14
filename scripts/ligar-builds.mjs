#!/usr/bin/env node
// Liga a prévia por branch do Workers Builds nos Workers listados em
// sites.json, pela API da Cloudflare. Uso: scripts/ligar-builds.md.
//
// Padrão: SIMULAÇÃO. Só lê e mostra o que faria. Escrita só com --aplicar.
// Cria SÓ o gatilho de prévia (as outras branches, npx wrangler versions upload).
// O gatilho de produção (main) não é criado nesta versão: bloqueado até
// liberação do dono. Se já existir e for igual ao esperado, é só reconhecido.
// Pode rodar de novo: lê os gatilhos que existem e só cria o que falta.
// Worker com gatilho que não bate com o sites.json não recebe escrita nenhuma.
// O token vem de CLOUDFLARE_API_TOKEN e nunca é gravado nem impresso (a saída é mascarada).
//
// Endpoints (especificação OpenAPI oficial da Cloudflare, client/v4):
//   GET  /accounts/{id}/workers/scripts                       nome -> tag do Worker
//   GET  /accounts/{id}/builds/tokens                         token de build existente
//   POST /accounts/{id}/builds/tokens                         só se não existir nenhum
//   GET  /accounts/{id}/builds/workers/{tag}/triggers         gatilhos que já existem
//   PUT  /accounts/{id}/builds/repos/connections              liga o repositório
//   POST /accounts/{id}/builds/triggers                       cria o gatilho

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

// Workers do Vitor, já com publicação automática. Fixo no código de propósito:
// mesmo que alguém os ponha no sites.json, o script recusa.
export const NUNCA_TOCAR = ["veredascafe", "cafeluziania"];

const NOME_TOKEN_BUILD = "Workers Builds - Achilles Media";

// Comandos que podem ir para a Cloudflare. Lista fechada: o que estiver no
// sites.json e não estiver aqui é recusado antes de qualquer chamada. Comando
// novo entra aqui, por PR.
export const COMANDOS_ACEITOS = {
  comando_build: [
    "",
    "npx opennextjs-cloudflare build",
    "npx wrangler pages functions build functions --outdir _fn --build-output-directory dist",
    "npm run build && npx wrangler pages functions build functions --outdir _fn --build-output-directory dist",
  ],
  comando_producao: ["npx wrangler deploy"],
  comando_previa: ["npx wrangler versions upload"],
};

// Pasta raiz: "/" (a raiz do repositório) ou um caminho relativo simples,
// sem "..", sem barra no começo ou no fim e sem barra invertida.
export function pastaRaizValida(pasta) {
  if (pasta === "/") return true;
  if (typeof pasta !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(pasta)) return false;
  return !pasta.split("/").some((parte) => parte === ".." || parte === ".");
}

// Novas tentativas em 429 e 5xx: esperas em segundos entre uma e outra.
const ESPERAS = [1, 2, 4];
const ESPERA_MAXIMA = 60;

const AJUDA = `Uso: node scripts/ligar-builds.mjs [opções]

Sem --aplicar, é simulação: mostra o que faria e não altera nada.

  --site a,b        só estes repositórios (pode repetir)
  --lote N          só os sites do lote N (campo lote do sites.json)
  --gatilho previa  opcional; previa é o único tipo criado nesta versão.
                    producao e todos são recusados: o gatilho da main está
                    bloqueado até liberação do dono
  --aplicar         cria de verdade a prévia que falta (exige --site ou --lote)
  --pular-conferencia
                    com --aplicar, segue mesmo sem conseguir conferir o formato
                    dos identificadores do GitHub num gatilho que já existe
  --sites-json ARQ  arquivo de sites (padrão: sites.json na raiz, que fica só
                    no disco, fora do git; o modelo é sites.exemplo.json)
  --ajuda           mostra esta ajuda

Variáveis de ambiente:
  CLOUDFLARE_API_TOKEN     token com Workers Builds (edição) e Workers Scripts
                           (leitura). Sem ele, a simulação mostra só o plano,
                           sem consultar a conta.
  CLOUDFLARE_ACCOUNT_ID    id da conta (32 caracteres hexadecimais)
  CLOUDFLARE_BUILD_TOKEN_NAME    escolhe o token de build, se houver mais de um
  CLOUDFLARE_BUILD_TOKEN_ID e CLOUDFLARE_BUILD_TOKEN_SECRET
                           só se a conta não tiver nenhum token de build: id e
                           segredo de um token da Cloudflare para registrar

Saída: 0 tudo certo; 1 erro; 2 terminou com pendências (ver a lista no fim).`;

class ErroDeUso extends Error {}

function lerArgumentos(argv) {
  const op = {
    sites: [],
    lote: null,
    gatilho: null,
    aplicar: false,
    pularConferencia: false,
    sitesJson: null,
    ajuda: false,
  };
  const valor = (i, nome) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) {
      throw new ErroDeUso(`${nome} precisa de um valor`);
    }
    return argv[i + 1];
  };
  const vistas = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--lote", "--gatilho", "--sites-json"].includes(a)) {
      if (vistas.has(a)) throw new ErroDeUso(`${a} só pode aparecer uma vez`);
      vistas.add(a);
    }
    if (a === "--aplicar") op.aplicar = true;
    else if (a === "--pular-conferencia") op.pularConferencia = true;
    else if (a === "--ajuda" || a === "-h" || a === "--help") op.ajuda = true;
    else if (a === "--site") {
      op.sites.push(
        ...valor(i++, a)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--lote") {
      const n = Number(valor(i++, a));
      if (!Number.isInteger(n) || n < 1) throw new ErroDeUso("--lote precisa de um número inteiro");
      op.lote = n;
    } else if (a === "--gatilho") {
      op.gatilho = valor(i++, a);
      if (["producao", "todos"].includes(op.gatilho)) {
        throw new ErroDeUso(
          `--gatilho ${op.gatilho} está bloqueado nesta versão: o gatilho de produção (main) só entra com liberação do dono. O script cria só o de prévia`,
        );
      }
      if (op.gatilho !== "previa") throw new ErroDeUso("--gatilho aceita só previa");
    } else if (a === "--sites-json") op.sitesJson = valor(i++, a);
    else throw new ErroDeUso(`opção desconhecida: ${a}`);
  }
  return op;
}

const CAMPOS_TEXTO = ["repo", "repo_id", "worker", "pasta_raiz", "comando_build", "comando_producao", "comando_previa"];

const TIPOS = ["A", "B", "C", "D"];

export function validarConfig(cfg) {
  const erros = [];
  const p = cfg?.provedor ?? {};
  for (const c of ["tipo", "conta_id", "conta_nome"]) {
    if (typeof p[c] !== "string" || p[c] === "") erros.push(`provedor.${c} ausente`);
  }
  if (typeof cfg?.branch_producao !== "string" || cfg.branch_producao === "") {
    erros.push("branch_producao ausente");
  }
  if (!Array.isArray(cfg?.sites) || cfg.sites.length === 0) {
    erros.push("sites vazio");
    return erros;
  }
  const repos = new Set();
  const workers = new Set();
  const ids = new Set();
  for (const s of cfg.sites) {
    const quem = s?.repo ?? "(sem repo)";
    for (const c of CAMPOS_TEXTO) {
      if (typeof s?.[c] !== "string") erros.push(`${quem}: campo ${c} ausente`);
    }
    for (const c of ["repo", "repo_id", "worker", "pasta_raiz", "comando_producao", "comando_previa"]) {
      if (s?.[c] === "") erros.push(`${quem}: campo ${c} vazio`);
    }
    if (typeof s?.worker_confirmado !== "boolean") erros.push(`${quem}: worker_confirmado ausente`);
    if (typeof s?.repo_id === "string" && s.repo_id !== "" && !/^\d+$/.test(s.repo_id)) {
      erros.push(`${quem}: repo_id precisa ser o id numérico do repositório no GitHub`);
    }
    for (const [c, aceitos] of Object.entries(COMANDOS_ACEITOS)) {
      if (typeof s?.[c] === "string" && !aceitos.includes(s[c])) {
        erros.push(`${quem}: ${c} não está na lista de comandos aceitos (COMANDOS_ACEITOS, no script)`);
      }
    }
    if (typeof s?.pasta_raiz === "string" && s.pasta_raiz !== "" && !pastaRaizValida(s.pasta_raiz)) {
      erros.push(`${quem}: pasta_raiz precisa ser "/" ou um caminho relativo sem ".."`);
    }
    if (!TIPOS.includes(s?.tipo)) erros.push(`${quem}: tipo precisa ser ${TIPOS.join(", ")}`);
    if (!Number.isInteger(s?.lote) || s.lote < 1) {
      erros.push(`${quem}: lote precisa ser um número inteiro a partir de 1`);
    }
    if (NUNCA_TOCAR.includes(s?.repo) || NUNCA_TOCAR.includes(s?.worker)) {
      erros.push(`${quem}: este Worker nunca é tocado pelo script; tire do sites.json`);
    }
    if (repos.has(s?.repo)) erros.push(`${quem}: repositório repetido`);
    if (workers.has(s?.worker)) erros.push(`${quem}: Worker ${s?.worker} repetido`);
    if (ids.has(s?.repo_id)) erros.push(`${quem}: repo_id ${s?.repo_id} repetido`);
    ids.add(s?.repo_id);
    repos.add(s?.repo);
    workers.add(s?.worker);
  }
  return erros;
}

function selecionar(cfg, op) {
  for (const nome of op.sites) {
    if (NUNCA_TOCAR.includes(nome)) {
      throw new ErroDeUso(`${nome} nunca é tocado por este script`);
    }
    if (!cfg.sites.some((s) => s.repo === nome)) {
      throw new ErroDeUso(`site não está no sites.json: ${nome}`);
    }
  }
  let sel = cfg.sites;
  if (op.sites.length > 0) sel = sel.filter((s) => op.sites.includes(s.repo));
  if (op.lote !== null) sel = sel.filter((s) => s.lote === op.lote);
  if (sel.length === 0) throw new ErroDeUso("nenhum site com esse filtro");
  return sel;
}

// Os dois gatilhos que um Worker pode ter. Só o de prévia é criado pelo
// script; o de produção serve para reconhecer um que já exista na conta.
export function gatilhosDesejados(site, branchProducao) {
  return [
    {
      tipo: "producao",
      rotulo: `produção (branch ${branchProducao})`,
      corpo: {
        trigger_name: `Producao (${branchProducao})`,
        build_command: site.comando_build,
        deploy_command: site.comando_producao,
        root_directory: site.pasta_raiz,
        branch_includes: [branchProducao],
        branch_excludes: [],
        path_includes: ["*"],
        path_excludes: [],
      },
    },
    {
      tipo: "previa",
      rotulo: "prévia (outras branches)",
      corpo: {
        trigger_name: "Previa (outras branches)",
        build_command: site.comando_build,
        deploy_command: site.comando_previa,
        root_directory: site.pasta_raiz,
        branch_includes: ["*"],
        branch_excludes: [branchProducao],
        path_includes: ["*"],
        path_excludes: [],
      },
    },
  ];
}

const mesmaLista = (a, b) => {
  const x = [...(a ?? [])].sort();
  const y = [...(b ?? [])].sort();
  return x.length === y.length && x.every((v, k) => v === y[k]);
};

// Compara um gatilho que já existe na conta com um dos desejados: comandos,
// pasta, branches, caminhos e o repositório a que está ligado. Lista vazia = igual.
function diferencas(existente, corpo, ligacao) {
  const difs = [];
  for (const c of ["build_command", "deploy_command", "root_directory"]) {
    if ((existente[c] ?? "") !== corpo[c]) {
      difs.push(`${c}: na conta "${existente[c] ?? ""}", no sites.json "${corpo[c]}"`);
    }
  }
  for (const c of ["branch_includes", "branch_excludes", "path_includes", "path_excludes"]) {
    if (!mesmaLista(existente[c], corpo[c])) {
      difs.push(`${c}: na conta ${JSON.stringify(existente[c] ?? [])}, no sites.json ${JSON.stringify(corpo[c])}`);
    }
  }
  const conexao = existente.repo_connection;
  if (!conexao) {
    difs.push("repo_connection: a conta não informou a que repositório o gatilho está ligado");
    return difs;
  }
  for (const c of ["repo_id", "provider_account_id"]) {
    if (String(conexao[c] ?? "") !== ligacao[c]) {
      difs.push(`${c}: na conta "${conexao[c] ?? ""}", no sites.json "${ligacao[c]}"`);
    }
  }
  return difs;
}

// Separa os gatilhos de um Worker em: iguais a um dos dois desejados (por tipo)
// e estranhos (não batem com nenhum, ou repetem um que já bateu).
function classificarExistentes(existentes, desejados, ligacao) {
  const iguais = new Map();
  const estranhos = [];
  for (const e of existentes) {
    const comparados = desejados.map((g) => ({ g, difs: diferencas(e, g.corpo, ligacao) }));
    const igual = comparados.find((c) => c.difs.length === 0);
    if (igual && !iguais.has(igual.g.tipo)) {
      iguais.set(igual.g.tipo, e);
    } else if (igual) {
      estranhos.push({ e, parecido: igual.g, difs: ["repetido: já existe outro gatilho igual a este"] });
    } else {
      const perto = comparados.reduce((a, b) => (b.difs.length < a.difs.length ? b : a));
      estranhos.push({ e, parecido: perto.g, difs: perto.difs });
    }
  }
  return { iguais, estranhos };
}

function criarCliente({ fetch, token, contaId, esperar, avisar }) {
  async function pedir(metodo, caminho, corpo) {
    const resp = await fetch(`${API}/accounts/${contaId}${caminho}`, {
      method: metodo,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    let json = null;
    try {
      json = await resp.json();
    } catch {
      // resposta sem JSON: tratado por quem chamou como erro
    }
    return { resp, json };
  }
  // 429: o pedido não foi atendido, então repetir é seguro em qualquer método.
  // 5xx: só repete o que pode ser repetido sem duplicar (GET e PUT). Um POST
  // que deu 5xx pode ter criado o gatilho; ali o script para, e a próxima
  // rodada lê a conta de novo e só cria o que faltar.
  const podeRepetir = (metodo, status) => status === 429 || (status >= 500 && status <= 599 && metodo !== "POST");
  async function chamar(metodo, caminho, corpo) {
    for (let tentativa = 0; ; tentativa++) {
      const { resp, json } = await pedir(metodo, caminho, corpo);
      if (resp.ok && json && json.success === true) return json;
      if (tentativa < ESPERAS.length && podeRepetir(metodo, resp.status)) {
        const pedido = Number(resp.headers?.get?.("retry-after"));
        const segundos = Number.isFinite(pedido) && pedido > 0 ? Math.min(pedido, ESPERA_MAXIMA) : ESPERAS[tentativa];
        avisar(
          `  (API ${metodo} ${caminho}: HTTP ${resp.status}; nova tentativa ${tentativa + 1} de ${ESPERAS.length} em ${segundos} s)`,
        );
        await esperar(segundos * 1000);
        continue;
      }
      const msgs = (json?.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim());
      throw new Error(`API ${metodo} ${caminho}: HTTP ${resp.status}${msgs.length ? ` (${msgs.join("; ")})` : ""}`);
    }
  }
  async function listarPaginado(caminho) {
    const itens = [];
    for (let pagina = 1; pagina <= 100; pagina++) {
      const json = await chamar("GET", `${caminho}?page=${pagina}&per_page=50`);
      itens.push(...(json.result ?? []));
      const total = json.result_info?.total_pages ?? 1;
      if (pagina >= total) break;
    }
    return itens;
  }
  return { chamar, listarPaginado };
}

function escolherTokenDeBuild(tokens, env) {
  const nome = env.CLOUDFLARE_BUILD_TOKEN_NAME;
  if (nome) {
    const achados = tokens.filter((t) => t.build_token_name === nome);
    if (achados.length === 1) return { token: achados[0] };
    return { problema: `há ${achados.length} tokens de build com o nome "${nome}"` };
  }
  if (tokens.length === 1) return { token: tokens[0] };
  if (tokens.length === 0) return { token: null };
  const nomes = tokens.map((t) => `"${t.build_token_name}"`).join(", ");
  return {
    problema: `há ${tokens.length} tokens de build (${nomes}); escolha um com CLOUDFLARE_BUILD_TOKEN_NAME`,
  };
}

// Confere, num gatilho que já existe (o Worker de referência, só leitura), se
// os identificadores do GitHub têm o mesmo formato dos de cada site selecionado.
// A especificação não diz se repo_id é o número ou o nome; a conta diz.
export async function conferirFormato({ api, cfg, tags, selecionados }) {
  const ref = cfg.referencia_formato;
  if (!ref) return { ok: null, motivo: "sites.json não tem referencia_formato" };
  const tag = tags.get(ref);
  if (!tag) return { ok: null, motivo: `Worker de referência ${ref} não existe na conta` };
  const json = await api.chamar("GET", `/builds/workers/${tag}/triggers`);
  const conexao = (json.result ?? [])
    .filter((g) => !g.deleted_on)
    .map((g) => g.repo_connection)
    .find(Boolean);
  if (!conexao) return { ok: null, motivo: `Worker de referência ${ref} não tem gatilho` };
  const problemas = [];
  if (conexao.provider_type !== cfg.provedor.tipo) {
    problemas.push(`provider_type: na conta "${conexao.provider_type}", no sites.json "${cfg.provedor.tipo}"`);
  }
  if (String(conexao.provider_account_id) !== cfg.provedor.conta_id) {
    problemas.push(
      `provider_account_id: na conta "${conexao.provider_account_id}", no sites.json "${cfg.provedor.conta_id}"`,
    );
  }
  const numerico = (v) => /^\d+$/.test(String(v));
  const fora = selecionados.filter((s) => numerico(s.repo_id) !== numerico(conexao.repo_id));
  if (fora.length > 0) {
    const quais = fora.map((s) => `${s.repo} "${s.repo_id}"`).join(", ");
    problemas.push(`repo_id: na conta tem o formato "${conexao.repo_id}"; no sites.json, ${quais}`);
  }
  return problemas.length ? { ok: false, problemas } : { ok: true, ref };
}

function mascarar(texto, env) {
  let limpo = texto;
  for (const segredo of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_BUILD_TOKEN_SECRET]) {
    if (typeof segredo !== "string" || segredo === "") continue;
    const pedacos = [segredo, ...segredo.split(/\s+/).filter((p) => p.length >= 8)];
    for (const p of pedacos) limpo = limpo.split(p).join("***");
  }
  return limpo;
}

export async function executar({
  argv = [],
  env = {},
  fetch = globalThis.fetch,
  saida = console.log,
  lerArquivo = (c) => readFileSync(c, "utf8"),
  esperar = (ms) => new Promise((ok) => setTimeout(ok, ms)),
} = {}) {
  // Nenhuma linha sai sem passar pela máscara: nem o token nem o segredo de
  // build aparecem, mesmo que venham dentro de uma mensagem de erro.
  const saidaCrua = saida;
  saida = (linha) => saidaCrua(mascarar(String(linha), env));

  let op;
  let cfg;
  let selecionados;
  try {
    op = lerArgumentos(argv);
    if (op.ajuda) {
      saida(AJUDA);
      return 0;
    }
    if (env.CLOUDFLARE_API_TOKEN && !/^[A-Za-z0-9_-]+$/.test(env.CLOUDFLARE_API_TOKEN)) {
      throw new ErroDeUso(
        "CLOUDFLARE_API_TOKEN tem caractere inesperado (espaço ou quebra de linha?). O valor não é mostrado",
      );
    }
    if (env.CLOUDFLARE_BUILD_TOKEN_SECRET && !/^[A-Za-z0-9_-]+$/.test(env.CLOUDFLARE_BUILD_TOKEN_SECRET)) {
      throw new ErroDeUso(
        "CLOUDFLARE_BUILD_TOKEN_SECRET tem caractere inesperado (espaço ou quebra de linha?). O valor não é mostrado",
      );
    }
    if (env.CLOUDFLARE_ACCOUNT_ID && !/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)) {
      throw new ErroDeUso(
        "CLOUDFLARE_ACCOUNT_ID precisa ter 32 caracteres de 0 a 9 e de a a f. O valor não é mostrado; confira se não trocou com o token",
      );
    }
    const caminho = op.sitesJson ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "sites.json");
    let texto;
    try {
      texto = lerArquivo(caminho);
    } catch (e) {
      throw new ErroDeUso(
        `não consegui ler ${caminho} (${e.code ?? e.message}). O sites.json fica fora do git; aponte o arquivo com --sites-json (modelo: sites.exemplo.json)`,
      );
    }
    try {
      cfg = JSON.parse(texto);
    } catch (e) {
      throw new ErroDeUso(`${caminho} não é um JSON válido: ${e.message}`);
    }
    const erros = validarConfig(cfg);
    if (erros.length > 0) {
      throw new ErroDeUso(`sites.json inválido:\n  - ${erros.join("\n  - ")}`);
    }
    selecionados = selecionar(cfg, op);
    if (op.aplicar) {
      if (op.sites.length === 0 && op.lote === null) {
        throw new ErroDeUso("--aplicar exige --site ou --lote (nunca todos de uma vez)");
      }
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
        throw new ErroDeUso("--aplicar exige CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID no ambiente");
      }
    }
  } catch (e) {
    if (!(e instanceof ErroDeUso)) throw e;
    saida(`ERRO: ${e.message}`);
    saida("Nada foi alterado. Veja --ajuda.");
    return 1;
  }

  // Só a prévia é criada. O gatilho de produção fica fora desta versão.
  const tiposPedidos = ["previa"];
  const temConta = Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
  const pendencias = [];
  const contagem = { existe: 0, criar: 0, criado: 0, diferente: 0, bloqueado: 0, semWorker: 0 };

  saida(
    op.aplicar
      ? "MODO: APLICAR. Cria na conta os gatilhos de prévia que faltam."
      : "MODO: SIMULAÇÃO. Nada é alterado; só mostra o que faria.",
  );
  saida(
    `Sites: ${selecionados.length} de ${cfg.sites.length}. Gatilho: só o de prévia. O de produção (main) não é criado nesta versão.`,
  );

  const imprimirGatilho = (g, estado) => {
    saida(`  - ${g.rotulo}: ${estado}`);
    saida(
      `      branches: inclui ${JSON.stringify(g.corpo.branch_includes)}, exclui ${JSON.stringify(g.corpo.branch_excludes)}`,
    );
    saida(`      build: ${g.corpo.build_command === "" ? "(nenhum)" : g.corpo.build_command}`);
    saida(`      publicação: ${g.corpo.deploy_command}`);
    saida(`      pasta raiz: ${g.corpo.root_directory}`);
  };
  const cabecalho = (site) => {
    const aviso = site.worker_confirmado ? "" : " [nome do Worker não confirmado pelo código]";
    saida("");
    saida(`${site.repo} -> Worker ${site.worker}${aviso} (lote ${site.lote}, tipo ${site.tipo})`);
  };

  if (!temConta) {
    saida("Sem CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID: mostro só o plano, sem consultar a conta.");
    for (const site of selecionados) {
      cabecalho(site);
      for (const g of gatilhosDesejados(site, cfg.branch_producao)) {
        if (!tiposPedidos.includes(g.tipo)) continue;
        imprimirGatilho(g, "a criar, se ainda não existir (conta não consultada)");
        contagem.criar++;
      }
    }
    saida("");
    saida(`Resumo: ${selecionados.length} Workers, ${contagem.criar} gatilhos no plano. Nenhuma chamada à API.`);
    return 0;
  }

  try {
    const api = criarCliente({
      fetch,
      token: env.CLOUDFLARE_API_TOKEN,
      contaId: env.CLOUDFLARE_ACCOUNT_ID,
      esperar,
      avisar: saida,
    });

    const scripts = (await api.chamar("GET", "/workers/scripts")).result ?? [];
    const tags = new Map(scripts.map((s) => [s.id, s.tag]));

    const escolha = escolherTokenDeBuild(await api.listarPaginado("/builds/tokens"), env);
    if (escolha.problema) {
      saida(`ERRO: ${escolha.problema}. Nada foi alterado.`);
      return 1;
    }
    let tokenDeBuild = escolha.token;
    saida(
      tokenDeBuild
        ? `Token de build: "${tokenDeBuild.build_token_name}" (já existe na conta).`
        : "Token de build: a conta não tem nenhum.",
    );

    const formato = await conferirFormato({ api, cfg, tags, selecionados });
    if (formato.ok === true) {
      saida(`Formato dos identificadores do GitHub: confere com o gatilho de ${formato.ref} (só leitura).`);
    } else if (formato.ok === false) {
      saida("ERRO: os identificadores do GitHub no sites.json não batem com os da conta:");
      for (const p of formato.problemas) saida(`  - ${p}`);
      saida("Nada foi alterado. Corrija o sites.json antes de aplicar.");
      return 1;
    } else {
      saida(`Formato dos identificadores do GitHub: não conferido (${formato.motivo}).`);
      if (op.aplicar && !op.pularConferencia) {
        saida("ERRO: sem essa conferência não aplico. Para seguir assim mesmo, use --pular-conferencia.");
        saida("Nada foi alterado.");
        return 1;
      }
    }

    for (const site of selecionados) {
      cabecalho(site);
      const tag = tags.get(site.worker);
      if (!tag) {
        saida("  Worker não existe na conta. Gatilho só pode ser criado depois da primeira publicação.");
        pendencias.push(`${site.repo}: Worker ${site.worker} não existe na conta`);
        contagem.semWorker++;
        continue;
      }
      // Gatilho apagado (deleted_on) não conta como existente.
      const existentes = ((await api.chamar("GET", `/builds/workers/${tag}/triggers`)).result ?? []).filter(
        (e) => !e.deleted_on,
      );
      const { iguais, estranhos } = classificarExistentes(existentes, gatilhosDesejados(site, cfg.branch_producao), {
        repo_id: site.repo_id,
        provider_account_id: cfg.provedor.conta_id,
      });
      for (const { e, parecido, difs } of estranhos) {
        const nome = e.trigger_name ?? e.trigger_uuid ?? "sem nome";
        saida(`  - gatilho "${nome}": já existe, mas DIFERENTE do sites.json. Não mexo`);
        saida(
          `      branches na conta: inclui ${JSON.stringify(e.branch_includes ?? [])}, exclui ${JSON.stringify(e.branch_excludes ?? [])}`,
        );
        for (const d of difs) saida(`      diferença do de ${parecido.tipo}: ${d}`);
        pendencias.push(`${site.repo}: gatilho "${nome}" não bate com o sites.json; nada foi escrito neste Worker`);
        contagem.diferente++;
      }
      const faltam = [];
      for (const g of gatilhosDesejados(site, cfg.branch_producao)) {
        if (!tiposPedidos.includes(g.tipo)) {
          // Produção: nunca criada aqui. Se já existe e é a esperada, só aviso.
          if (iguais.has(g.tipo)) imprimirGatilho(g, "já existe, igual. Não é criado nem alterado por este script");
          continue;
        }
        if (iguais.has(g.tipo)) {
          imprimirGatilho(g, "já existe, igual. Nada a fazer");
          contagem.existe++;
        } else if (estranhos.length > 0) {
          // Com gatilho que não reconheço no Worker, criar outro pode duplicar a publicação.
          imprimirGatilho(g, "FALTA, mas não crio enquanto este Worker tiver gatilho diferente");
          contagem.bloqueado++;
        } else {
          faltam.push(g);
        }
      }
      if (faltam.length === 0) continue;

      if (!op.aplicar) {
        saida(`  - ligação do repositório ${cfg.provedor.conta_nome}/${site.repo}: seria criada ou confirmada`);
        for (const g of faltam) {
          imprimirGatilho(g, "FALTA. Seria criado");
          contagem.criar++;
        }
        continue;
      }

      if (!tokenDeBuild) {
        if (!env.CLOUDFLARE_BUILD_TOKEN_ID || !env.CLOUDFLARE_BUILD_TOKEN_SECRET) {
          saida("ERRO: a conta não tem token de build. Crie um pelo painel (basta ligar um Worker ao Git uma vez)");
          saida("ou informe CLOUDFLARE_BUILD_TOKEN_ID e CLOUDFLARE_BUILD_TOKEN_SECRET. Parei aqui.");
          return 1;
        }
        tokenDeBuild = (
          await api.chamar("POST", "/builds/tokens", {
            build_token_name: NOME_TOKEN_BUILD,
            build_token_secret: env.CLOUDFLARE_BUILD_TOKEN_SECRET,
            cloudflare_token_id: env.CLOUDFLARE_BUILD_TOKEN_ID,
          })
        ).result;
        saida(`  token de build "${NOME_TOKEN_BUILD}" registrado.`);
      }
      const conexao = (
        await api.chamar("PUT", "/builds/repos/connections", {
          provider_type: cfg.provedor.tipo,
          provider_account_id: cfg.provedor.conta_id,
          provider_account_name: cfg.provedor.conta_nome,
          repo_id: site.repo_id,
          repo_name: site.repo,
        })
      ).result;
      saida(`  - ligação do repositório ${cfg.provedor.conta_nome}/${site.repo}: confirmada`);
      for (const g of faltam) {
        await api.chamar("POST", "/builds/triggers", {
          ...g.corpo,
          external_script_id: tag,
          build_token_uuid: tokenDeBuild.build_token_uuid,
          repo_connection_uuid: conexao.repo_connection_uuid,
        });
        imprimirGatilho(g, "CRIADO");
        contagem.criado++;
      }
    }
  } catch (e) {
    saida(`ERRO: ${e.message}`);
    saida(
      op.aplicar
        ? "Parei aqui. O que já foi criado continua criado; rode de novo para completar."
        : "Parei aqui. Simulação: nenhuma escrita foi feita.",
    );
    if (pendencias.length > 0) {
      saida("Pendências achadas antes do erro:");
      for (const p of pendencias) saida(`  - ${p}`);
    }
    return 1;
  }

  saida("");
  saida(
    `Resumo: ${selecionados.length} Workers; ${contagem.existe} gatilhos de prévia já existiam, ` +
      (op.aplicar ? `${contagem.criado} criados` : `${contagem.criar} seriam criados`) +
      `, ${contagem.diferente} diferentes (${contagem.bloqueado} não criados por isso)` +
      `, ${contagem.semWorker} Workers ausentes na conta.`,
  );
  if (!op.aplicar) saida("Simulação: nenhuma escrita foi feita.");
  if (pendencias.length > 0) {
    saida("Pendências:");
    for (const p of pendencias) saida(`  - ${p}`);
    return 2;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await executar({ argv: process.argv.slice(2), env: process.env });
}
