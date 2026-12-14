#!/usr/bin/env node
// Liga o Workers Builds (publicação automática com prévia por branch) nos
// Workers listados em sites.json, pela API da Cloudflare.
//
// Padrão: SIMULAÇÃO. Só lê e mostra o que faria. Escrita só com --aplicar.
// Pode rodar de novo: lê os gatilhos que existem e só cria o que falta.
// O token vem de CLOUDFLARE_API_TOKEN e nunca é gravado nem impresso.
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

const AJUDA = `Uso: node scripts/ligar-builds.mjs [opções]

Sem --aplicar, é simulação: mostra o que faria e não altera nada.

  --site a,b        só estes repositórios (pode repetir)
  --lote N          só os sites do lote N (seção 6 do plano)
  --gatilho TIPO    previa | producao | todos (na simulação o padrão é todos;
                    com --aplicar é obrigatório)
  --aplicar         cria de verdade o que falta (exige --site ou --lote)
  --pular-conferencia
                    com --aplicar, segue mesmo sem conseguir conferir o formato
                    dos identificadores do GitHub num gatilho que já existe
  --sites-json ARQ  outro arquivo de sites (padrão: sites.json na raiz)
  --ajuda           mostra esta ajuda

Variáveis de ambiente:
  CLOUDFLARE_API_TOKEN     token com Workers Builds (edição) e Workers Scripts
                           (leitura). Sem ele, a simulação mostra só o plano,
                           sem consultar a conta.
  CLOUDFLARE_ACCOUNT_ID    id da conta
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
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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
      if (!["previa", "producao", "todos"].includes(op.gatilho)) {
        throw new ErroDeUso("--gatilho aceita previa, producao ou todos");
      }
    } else if (a === "--sites-json") op.sitesJson = valor(i++, a);
    else throw new ErroDeUso(`opção desconhecida: ${a}`);
  }
  return op;
}

const CAMPOS_TEXTO = [
  "repo",
  "repo_id",
  "worker",
  "pasta_raiz",
  "comando_build",
  "comando_producao",
  "comando_previa",
];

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
  for (const s of cfg.sites) {
    const quem = s?.repo ?? "(sem repo)";
    for (const c of CAMPOS_TEXTO) {
      if (typeof s?.[c] !== "string") erros.push(`${quem}: campo ${c} ausente`);
    }
    for (const c of ["repo", "repo_id", "worker", "pasta_raiz", "comando_producao", "comando_previa"]) {
      if (s?.[c] === "") erros.push(`${quem}: campo ${c} vazio`);
    }
    if (typeof s?.worker_confirmado !== "boolean") erros.push(`${quem}: worker_confirmado ausente`);
    if (!Number.isInteger(s?.lote)) erros.push(`${quem}: lote ausente`);
    if (NUNCA_TOCAR.includes(s?.repo) || NUNCA_TOCAR.includes(s?.worker)) {
      erros.push(`${quem}: este Worker nunca é tocado pelo script; tire do sites.json`);
    }
    if (repos.has(s?.repo)) erros.push(`${quem}: repositório repetido`);
    if (workers.has(s?.worker)) erros.push(`${quem}: Worker ${s?.worker} repetido`);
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

// Os dois gatilhos que cada Worker deve ter.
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

// Diz de que tipo é um gatilho que já existe na conta.
function tipoDoExistente(g, branchProducao) {
  if ((g.branch_includes ?? []).includes(branchProducao)) return "producao";
  if ((g.branch_excludes ?? []).includes(branchProducao)) return "previa";
  return null;
}

function diferencas(existente, corpo) {
  const difs = [];
  for (const c of ["build_command", "deploy_command", "root_directory"]) {
    if ((existente[c] ?? "") !== corpo[c]) {
      difs.push(`${c}: na conta "${existente[c] ?? ""}", no sites.json "${corpo[c]}"`);
    }
  }
  return difs;
}

function criarCliente({ fetch, token, contaId }) {
  async function chamar(metodo, caminho, corpo) {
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
      // resposta sem JSON: tratado abaixo como erro
    }
    if (!resp.ok || !json || json.success !== true) {
      const msgs = (json?.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim());
      throw new Error(
        `API ${metodo} ${caminho}: HTTP ${resp.status}${msgs.length ? ` (${msgs.join("; ")})` : ""}`,
      );
    }
    return json;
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
// os identificadores do GitHub têm o mesmo formato dos que estão no sites.json.
// A especificação não diz se repo_id é o número ou o nome; a conta diz.
async function conferirFormato({ api, cfg, tags }) {
  const ref = cfg.referencia_formato;
  if (!ref) return { ok: null, motivo: "sites.json não tem referencia_formato" };
  const tag = tags.get(ref);
  if (!tag) return { ok: null, motivo: `Worker de referência ${ref} não existe na conta` };
  const json = await api.chamar("GET", `/builds/workers/${tag}/triggers`);
  const conexao = (json.result ?? []).map((g) => g.repo_connection).find(Boolean);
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
  if (numerico(conexao.repo_id) !== numerico(cfg.sites[0].repo_id)) {
    problemas.push(
      `repo_id: na conta tem o formato "${conexao.repo_id}", no sites.json "${cfg.sites[0].repo_id}"`,
    );
  }
  return problemas.length ? { ok: false, problemas } : { ok: true, ref };
}

export async function executar({
  argv = [],
  env = {},
  fetch = globalThis.fetch,
  saida = console.log,
  lerArquivo = (c) => readFileSync(c, "utf8"),
} = {}) {
  let op;
  let cfg;
  let selecionados;
  try {
    op = lerArgumentos(argv);
    if (op.ajuda) {
      saida(AJUDA);
      return 0;
    }
    const caminho =
      op.sitesJson ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "sites.json");
    cfg = JSON.parse(lerArquivo(caminho));
    const erros = validarConfig(cfg);
    if (erros.length > 0) {
      throw new ErroDeUso(`sites.json inválido:\n  - ${erros.join("\n  - ")}`);
    }
    selecionados = selecionar(cfg, op);
    if (op.aplicar) {
      if (op.sites.length === 0 && op.lote === null) {
        throw new ErroDeUso("--aplicar exige --site ou --lote (nunca todos de uma vez)");
      }
      if (op.gatilho === null) {
        throw new ErroDeUso("--aplicar exige --gatilho previa, producao ou todos");
      }
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
        throw new ErroDeUso("--aplicar exige CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID no ambiente");
      }
    }
  } catch (e) {
    if (!(e instanceof ErroDeUso) && !(e instanceof SyntaxError) && e.code !== "ENOENT") throw e;
    saida(`ERRO: ${e.message}`);
    saida("Nada foi alterado. Veja --ajuda.");
    return 1;
  }

  const tiposPedidos = op.gatilho === null || op.gatilho === "todos" ? ["producao", "previa"] : [op.gatilho];
  const temConta = Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
  const pendencias = [];
  const contagem = { existe: 0, criar: 0, criado: 0, diferente: 0, semWorker: 0 };

  saida(
    op.aplicar
      ? "MODO: APLICAR. Cria na conta os gatilhos que faltam."
      : "MODO: SIMULAÇÃO. Nada é alterado; só mostra o que faria.",
  );
  saida(`Sites: ${selecionados.length} de ${cfg.sites.length}. Gatilhos: ${tiposPedidos.join(" e ")}.`);

  const imprimirGatilho = (g, estado) => {
    saida(`  - ${g.rotulo}: ${estado}`);
    saida(`      branches: inclui ${JSON.stringify(g.corpo.branch_includes)}, exclui ${JSON.stringify(g.corpo.branch_excludes)}`);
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

    const formato = await conferirFormato({ api, cfg, tags });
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
      const existentes = (await api.chamar("GET", `/builds/workers/${tag}/triggers`)).result ?? [];
      const faltam = [];
      for (const g of gatilhosDesejados(site, cfg.branch_producao)) {
        if (!tiposPedidos.includes(g.tipo)) continue;
        const ja = existentes.find((e) => tipoDoExistente(e, cfg.branch_producao) === g.tipo);
        if (!ja) {
          faltam.push(g);
          continue;
        }
        const difs = diferencas(ja, g.corpo);
        if (difs.length === 0) {
          imprimirGatilho(g, "já existe, igual. Nada a fazer");
          contagem.existe++;
        } else {
          imprimirGatilho(g, "já existe, mas DIFERENTE do sites.json. Não mexo");
          for (const d of difs) saida(`      diferença: ${d}`);
          pendencias.push(`${site.repo}: gatilho de ${g.tipo} existe com configuração diferente`);
          contagem.diferente++;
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
    saida("Parei aqui. O que já foi criado continua criado; rode de novo para completar.");
    return 1;
  }

  saida("");
  saida(
    `Resumo: ${selecionados.length} Workers; ${contagem.existe} gatilhos já existiam, ` +
      (op.aplicar ? `${contagem.criado} criados` : `${contagem.criar} seriam criados`) +
      `, ${contagem.diferente} diferentes, ${contagem.semWorker} Workers ausentes na conta.`,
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
