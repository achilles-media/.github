#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

export const PROTECTED_WORKERS = ["veredascafe", "cafeluziania"];

const BUILD_TOKEN_NAME = "Workers Builds - Achilles Media";

export const ALLOWED_COMMANDS = {
  build_command: [
    "",
    "npx opennextjs-cloudflare build",
    "npx wrangler pages functions build functions --outdir _fn --build-output-directory dist",
    "npm run build && npx wrangler pages functions build functions --outdir _fn --build-output-directory dist",
  ],
  production_command: ["npx wrangler deploy"],
  preview_command: ["npx wrangler versions upload"],
};

export function isValidRootDirectory(directory) {
  if (directory === "/") return true;
  if (typeof directory !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(directory)) return false;
  return !directory.split("/").some((part) => part === ".." || part === ".");
}

const RETRY_DELAYS = [1, 2, 4];
const MAX_DELAY = 60;

const HELP = `Uso: node scripts/setup-builds.mjs [opções]

Sem --apply, é simulação: mostra o que faria e não altera nada.

  --site a,b        só estes repositórios (pode repetir)
  --batch N          só os sites do lote N (campo batch do sites.json)
  --trigger preview  opcional; preview é o único tipo criado nesta versão.
                    production e all são recusados: o gatilho da main está
                    bloqueado até liberação do dono
  --apply         cria de verdade a prévia que falta (exige --site ou --batch)
  --skip-verification
                    com --apply, segue mesmo sem conseguir conferir o formato
                    dos identificadores do GitHub num gatilho que já existe
  --sites-json ARQ  arquivo de sites (padrão: sites.json na raiz, que fica só
                    no disco, fora do git; o modelo é sites.example.json)
  --help           mostra esta ajuda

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

class UsageError extends Error {}

function parseOptions(argv) {
  const op = {
    sites: [],
    batch: null,
    trigger: null,
    apply: false,
    skipVerification: false,
    sitesJson: null,
    help: false,
  };
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) {
      throw new UsageError(`${name} precisa de um valor`);
    }
    return argv[i + 1];
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--batch", "--trigger", "--sites-json"].includes(a)) {
      if (seen.has(a)) throw new UsageError(`${a} só pode aparecer uma vez`);
      seen.add(a);
    }
    if (a === "--apply") op.apply = true;
    else if (a === "--skip-verification") op.skipVerification = true;
    else if (a === "--help" || a === "-h") op.help = true;
    else if (a === "--site") {
      op.sites.push(
        ...value(i++, a)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--batch") {
      const n = Number(value(i++, a));
      if (!Number.isInteger(n) || n < 1) throw new UsageError("--batch precisa de um número inteiro");
      op.batch = n;
    } else if (a === "--trigger") {
      op.trigger = value(i++, a);
      if (["production", "all"].includes(op.trigger)) {
        throw new UsageError(
          `--trigger ${op.trigger} está bloqueado nesta versão: o gatilho de produção (main) só entra com liberação do dono. O script cria só o de prévia`,
        );
      }
      if (op.trigger !== "preview") throw new UsageError("--trigger aceita só preview");
    } else if (a === "--sites-json") op.sitesJson = value(i++, a);
    else throw new UsageError(`opção desconhecida: ${a}`);
  }
  return op;
}

const STRING_FIELDS = [
  "repo",
  "repo_id",
  "worker",
  "root_directory",
  "build_command",
  "production_command",
  "preview_command",
];

const TYPES = ["A", "B", "C", "D"];

export function validateConfig(cfg) {
  const errors = [];
  const p = cfg?.provider ?? {};
  for (const c of ["type", "account_id", "account_name"]) {
    if (typeof p[c] !== "string" || p[c] === "") errors.push(`provider.${c} ausente`);
  }
  if (cfg?.production_branch !== "main") {
    errors.push("production_branch must be main during the preview pilot");
  }
  if (!Array.isArray(cfg?.sites) || cfg.sites.length === 0) {
    errors.push("sites vazio");
    return errors;
  }
  const repos = new Set();
  const workers = new Set();
  const ids = new Set();
  for (const s of cfg.sites) {
    const label = s?.repo ?? "(sem repo)";
    for (const c of STRING_FIELDS) {
      if (typeof s?.[c] !== "string") errors.push(`${label}: campo ${c} ausente`);
    }
    for (const c of ["repo", "repo_id", "worker", "root_directory", "production_command", "preview_command"]) {
      if (s?.[c] === "") errors.push(`${label}: campo ${c} vazio`);
    }
    if (typeof s?.worker_confirmed !== "boolean") errors.push(`${label}: worker_confirmed ausente`);
    if (typeof s?.repo_id === "string" && s.repo_id !== "" && !/^\d+$/.test(s.repo_id)) {
      errors.push(`${label}: repo_id precisa ser o id numérico do repositório no GitHub`);
    }
    for (const [c, allowed] of Object.entries(ALLOWED_COMMANDS)) {
      if (typeof s?.[c] === "string" && !allowed.includes(s[c])) {
        errors.push(`${label}: ${c} não está na lista de comandos aceitos (ALLOWED_COMMANDS, no script)`);
      }
    }
    if (typeof s?.root_directory === "string" && s.root_directory !== "" && !isValidRootDirectory(s.root_directory)) {
      errors.push(`${label}: root_directory precisa ser "/" ou um caminho relativo sem ".."`);
    }
    if (!TYPES.includes(s?.type)) errors.push(`${label}: tipo precisa ser ${TYPES.join(", ")}`);
    if (!Number.isInteger(s?.batch) || s.batch < 1) {
      errors.push(`${label}: lote precisa ser um número inteiro a partir de 1`);
    }
    if (PROTECTED_WORKERS.includes(s?.repo) || PROTECTED_WORKERS.includes(s?.worker)) {
      errors.push(`${label}: este Worker nunca é tocado pelo script; tire do sites.json`);
    }
    if (repos.has(s?.repo)) errors.push(`${label}: repositório repetido`);
    if (workers.has(s?.worker)) errors.push(`${label}: Worker ${s?.worker} repetido`);
    if (ids.has(s?.repo_id)) errors.push(`${label}: repo_id ${s?.repo_id} repetido`);
    ids.add(s?.repo_id);
    repos.add(s?.repo);
    workers.add(s?.worker);
  }
  return errors;
}

function selectSites(cfg, op) {
  for (const name of op.sites) {
    if (PROTECTED_WORKERS.includes(name)) {
      throw new UsageError(`${name} nunca é tocado por este script`);
    }
    if (!cfg.sites.some((s) => s.repo === name)) {
      throw new UsageError(`site não está no sites.json: ${name}`);
    }
  }
  let selection = cfg.sites;
  if (op.sites.length > 0) selection = selection.filter((s) => op.sites.includes(s.repo));
  if (op.batch !== null) selection = selection.filter((s) => s.batch === op.batch);
  if (selection.length === 0) throw new UsageError("nenhum site com esse filtro");
  return selection;
}

// Recognize existing production triggers for comparison only. Never create or update them.
export function expectedTriggers(site, productionBranch) {
  return [
    {
      type: "production",
      label: `produção (branch ${productionBranch})`,
      body: {
        trigger_name: `Production (${productionBranch})`,
        build_command: site.build_command,
        deploy_command: site.production_command,
        root_directory: site.root_directory,
        branch_includes: [productionBranch],
        branch_excludes: [],
        path_includes: ["*"],
        path_excludes: [],
      },
    },
    {
      type: "preview",
      label: "prévia (outras branches)",
      body: {
        trigger_name: "Branch previews",
        build_command: site.build_command,
        deploy_command: site.preview_command,
        root_directory: site.root_directory,
        branch_includes: ["*"],
        branch_excludes: [productionBranch],
        path_includes: ["*"],
        path_excludes: [],
      },
    },
  ];
}

const sameList = (a, b) => {
  const x = [...(a ?? [])].sort();
  const y = [...(b ?? [])].sort();
  return x.length === y.length && x.every((v, k) => v === y[k]);
};

function differences(existing, body, connectionSpec) {
  const diffs = [];
  for (const c of ["build_command", "deploy_command", "root_directory"]) {
    if ((existing[c] ?? "") !== body[c]) {
      diffs.push(`${c}: na conta "${existing[c] ?? ""}", no sites.json "${body[c]}"`);
    }
  }
  for (const c of ["branch_includes", "branch_excludes", "path_includes", "path_excludes"]) {
    if (!sameList(existing[c], body[c])) {
      diffs.push(`${c}: na conta ${JSON.stringify(existing[c] ?? [])}, no sites.json ${JSON.stringify(body[c])}`);
    }
  }
  const connection = existing.repo_connection;
  if (!connection) {
    diffs.push("repo_connection: a conta não informou a que repositório o gatilho está ligado");
    return diffs;
  }
  for (const c of ["repo_id", "provider_account_id"]) {
    if (String(connection[c] ?? "") !== connectionSpec[c]) {
      diffs.push(`${c}: na conta "${connection[c] ?? ""}", no sites.json "${connectionSpec[c]}"`);
    }
  }
  return diffs;
}

function classifyExisting(existingTriggers, expectedTriggersList, connectionSpec) {
  const matches = new Map();
  const unknownTriggers = [];
  for (const e of existingTriggers) {
    const comparisons = expectedTriggersList.map((g) => ({ g, diffs: differences(e, g.body, connectionSpec) }));
    const match = comparisons.find((c) => c.diffs.length === 0);
    if (match && !matches.has(match.g.type)) {
      matches.set(match.g.type, e);
    } else if (match) {
      unknownTriggers.push({ e, closest: match.g, diffs: ["repetido: já existe outro gatilho igual a este"] });
    } else {
      const nearest = comparisons.reduce((a, b) => (b.diffs.length < a.diffs.length ? b : a));
      unknownTriggers.push({ e, closest: nearest.g, diffs: nearest.diffs });
    }
  }
  return { matches, unknownTriggers };
}

function createClient({ fetch, token, accountId, wait, warn }) {
  async function request(method, path, body) {
    const resp = await fetch(`${API}/accounts/${accountId}${path}`, {
      method: method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await resp.json();
    } catch {}
    return { resp, json };
  }
  // A failed POST may have succeeded remotely. Reconcile on the next run instead of replaying it.
  const canRetry = (method, status) => status === 429 || (status >= 500 && status <= 599 && method !== "POST");
  async function call(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const { resp, json } = await request(method, path, body);
      if (resp.ok && json && json.success === true) return json;
      if (attempt < RETRY_DELAYS.length && canRetry(method, resp.status)) {
        const requestInfo = Number(resp.headers?.get?.("retry-after"));
        const seconds =
          Number.isFinite(requestInfo) && requestInfo > 0 ? Math.min(requestInfo, MAX_DELAY) : RETRY_DELAYS[attempt];
        warn(
          `  (API ${method} ${path}: HTTP ${resp.status}; nova tentativa ${attempt + 1} de ${RETRY_DELAYS.length} em ${seconds} s)`,
        );
        await wait(seconds * 1000);
        continue;
      }
      const msgs = (json?.errors ?? []).map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim());
      throw new Error(`API ${method} ${path}: HTTP ${resp.status}${msgs.length ? ` (${msgs.join("; ")})` : ""}`);
    }
  }
  async function listPages(path) {
    const items = [];
    for (let page = 1; page <= 100; page++) {
      const json = await call("GET", `${path}?page=${page}&per_page=50`);
      items.push(...(json.result ?? []));
      const total = json.result_info?.total_pages ?? 1;
      if (page >= total) break;
    }
    return items;
  }
  return { call, listPages };
}

function selectBuildToken(tokens, env) {
  const name = env.CLOUDFLARE_BUILD_TOKEN_NAME;
  if (name) {
    const found = tokens.filter((t) => t.build_token_name === name);
    if (found.length === 1) return { token: found[0] };
    return { issue: `há ${found.length} tokens de build com o nome "${name}"` };
  }
  if (tokens.length === 1) return { token: tokens[0] };
  if (tokens.length === 0) return { token: null };
  const names = tokens.map((t) => `"${t.build_token_name}"`).join(", ");
  return {
    issue: `há ${tokens.length} tokens de build (${names}); escolha um com CLOUDFLARE_BUILD_TOKEN_NAME`,
  };
}

export async function checkIdFormat({ api, cfg, tags, selected }) {
  const ref = cfg.reference_worker;
  if (!ref) return { ok: null, reason: "sites.json não tem reference_worker" };
  const tag = tags.get(ref);
  if (!tag) return { ok: null, reason: `Worker de referência ${ref} não existe na conta` };
  const json = await api.call("GET", `/builds/workers/${tag}/triggers`);
  const connection = (json.result ?? [])
    .filter((g) => !g.deleted_on)
    .map((g) => g.repo_connection)
    .find(Boolean);
  if (!connection) return { ok: null, reason: `Worker de referência ${ref} não tem gatilho` };
  const issues = [];
  if (connection.provider_type !== cfg.provider.type) {
    issues.push(`provider_type: na conta "${connection.provider_type}", no sites.json "${cfg.provider.type}"`);
  }
  if (String(connection.provider_account_id) !== cfg.provider.account_id) {
    issues.push(
      `provider_account_id: na conta "${connection.provider_account_id}", no sites.json "${cfg.provider.account_id}"`,
    );
  }
  const numeric = (v) => /^\d+$/.test(String(v));
  const outside = selected.filter((s) => numeric(s.repo_id) !== numeric(connection.repo_id));
  if (outside.length > 0) {
    const details = outside.map((s) => `${s.repo} "${s.repo_id}"`).join(", ");
    issues.push(`repo_id: na conta tem o formato "${connection.repo_id}"; no sites.json, ${details}`);
  }
  return issues.length ? { ok: false, issues } : { ok: true, ref };
}

function redact(text, env) {
  let clean = text;
  for (const secret of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_BUILD_TOKEN_SECRET]) {
    if (typeof secret !== "string" || secret === "") continue;
    const chunks = [secret, ...secret.split(/\s+/).filter((p) => p.length >= 8)];
    for (const p of chunks) clean = clean.split(p).join("***");
  }
  return clean;
}

export async function run({
  argv = [],
  env = {},
  fetch = globalThis.fetch,
  output = console.log,
  readFile = (c) => readFileSync(c, "utf8"),
  wait = (ms) => new Promise((ok) => setTimeout(ok, ms)),
} = {}) {
  const rawOutput = output;
  output = (line) => rawOutput(redact(String(line), env));

  let op;
  let cfg;
  let selected;
  try {
    op = parseOptions(argv);
    if (op.help) {
      output(HELP);
      return 0;
    }
    if (env.CLOUDFLARE_API_TOKEN && !/^[A-Za-z0-9_-]+$/.test(env.CLOUDFLARE_API_TOKEN)) {
      throw new UsageError(
        "CLOUDFLARE_API_TOKEN tem caractere inesperado (espaço ou quebra de linha?). O valor não é mostrado",
      );
    }
    if (env.CLOUDFLARE_BUILD_TOKEN_SECRET && !/^[A-Za-z0-9_-]+$/.test(env.CLOUDFLARE_BUILD_TOKEN_SECRET)) {
      throw new UsageError(
        "CLOUDFLARE_BUILD_TOKEN_SECRET tem caractere inesperado (espaço ou quebra de linha?). O valor não é mostrado",
      );
    }
    if (env.CLOUDFLARE_ACCOUNT_ID && !/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID)) {
      throw new UsageError(
        "CLOUDFLARE_ACCOUNT_ID precisa ter 32 caracteres de 0 a 9 e de a a f. O valor não é mostrado; confira se não trocou com o token",
      );
    }
    const path = op.sitesJson ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "sites.json");
    let text;
    try {
      text = readFile(path);
    } catch (e) {
      throw new UsageError(
        `não consegui ler ${path} (${e.code ?? e.message}). O sites.json fica fora do git; aponte o arquivo com --sites-json (modelo: sites.example.json)`,
      );
    }
    try {
      cfg = JSON.parse(text);
    } catch (e) {
      throw new UsageError(`${path} não é um JSON válido: ${e.message}`);
    }
    const errors = validateConfig(cfg);
    if (errors.length > 0) {
      throw new UsageError(`sites.json inválido:\n  - ${errors.join("\n  - ")}`);
    }
    selected = selectSites(cfg, op);
    if (op.apply) {
      if (op.sites.length === 0 && op.batch === null) {
        throw new UsageError("--apply exige --site ou --batch (nunca todos de uma vez)");
      }
      // Validate the whole selection before sending any requests, even for a batch.
      const unconfirmed = selected.filter((site) => !site.worker_confirmed);
      if (unconfirmed.length) {
        throw new UsageError(`Unconfirmed Worker names: ${unconfirmed.map((site) => site.worker).join(", ")}`);
      }
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
        throw new UsageError("--apply exige CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID no ambiente");
      }
    }
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    output(`ERRO: ${e.message}`);
    output("Nada foi alterado. Veja --help.");
    return 1;
  }

  const requestedTypes = ["preview"];
  const hasAccount = Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
  const pending = [];
  const counts = { exists: 0, planned: 0, created: 0, different: 0, blocked: 0, missingWorker: 0 };

  output(
    op.apply
      ? "MODO: APLICAR. Cria na conta os gatilhos de prévia que faltam."
      : "MODO: SIMULAÇÃO. Nada é alterado; só mostra o que faria.",
  );
  output(
    `Sites: ${selected.length} de ${cfg.sites.length}. Gatilho: só o de prévia. O de produção (main) não é criado nesta versão.`,
  );

  const printTrigger = (g, state) => {
    output(`  - ${g.label}: ${state}`);
    output(
      `      branches: inclui ${JSON.stringify(g.body.branch_includes)}, exclui ${JSON.stringify(g.body.branch_excludes)}`,
    );
    output(`      build: ${g.body.build_command === "" ? "(nenhum)" : g.body.build_command}`);
    output(`      publicação: ${g.body.deploy_command}`);
    output(`      pasta raiz: ${g.body.root_directory}`);
  };
  const header = (site) => {
    const warning = site.worker_confirmed ? "" : " [nome do Worker não confirmado pelo código]";
    output("");
    output(`${site.repo} -> Worker ${site.worker}${warning} (lote ${site.batch}, tipo ${site.type})`);
  };

  if (!hasAccount) {
    output("Sem CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID: mostro só o plano, sem consultar a conta.");
    for (const site of selected) {
      header(site);
      for (const g of expectedTriggers(site, cfg.production_branch)) {
        if (!requestedTypes.includes(g.type)) continue;
        printTrigger(g, "a criar, se ainda não existir (conta não consultada)");
        counts.planned++;
      }
    }
    output("");
    output(`Resumo: ${selected.length} Workers, ${counts.planned} gatilhos no plano. Nenhuma chamada à API.`);
    return 0;
  }

  try {
    const api = createClient({
      fetch,
      token: env.CLOUDFLARE_API_TOKEN,
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      wait,
      warn: output,
    });

    const scripts = (await api.call("GET", "/workers/scripts")).result ?? [];
    const tags = new Map(scripts.map((s) => [s.id, s.tag]));

    const choice = selectBuildToken(await api.listPages("/builds/tokens"), env);
    if (choice.issue) {
      output(`ERRO: ${choice.issue}. Nada foi alterado.`);
      return 1;
    }
    let buildToken = choice.token;
    output(
      buildToken
        ? `Token de build: "${buildToken.build_token_name}" (já existe na conta).`
        : "Token de build: a conta não tem nenhum.",
    );

    const format = await checkIdFormat({ api, cfg, tags, selected });
    if (format.ok === true) {
      output(`Formato dos identificadores do GitHub: confere com o gatilho de ${format.ref} (só leitura).`);
    } else if (format.ok === false) {
      output("ERRO: os identificadores do GitHub no sites.json não batem com os da conta:");
      for (const p of format.issues) output(`  - ${p}`);
      output("Nada foi alterado. Corrija o sites.json antes de aplicar.");
      return 1;
    } else {
      output(`Formato dos identificadores do GitHub: não conferido (${format.reason}).`);
      if (op.apply && !op.skipVerification) {
        output("ERRO: sem essa conferência não aplico. Para seguir assim mesmo, use --skip-verification.");
        output("Nada foi alterado.");
        return 1;
      }
    }

    for (const site of selected) {
      header(site);
      const tag = tags.get(site.worker);
      if (!tag) {
        output("  Worker não existe na conta. Gatilho só pode ser criado depois da primeira publicação.");
        pending.push(`${site.repo}: Worker ${site.worker} não existe na conta`);
        counts.missingWorker++;
        continue;
      }
      const existingTriggers = ((await api.call("GET", `/builds/workers/${tag}/triggers`)).result ?? []).filter(
        (e) => !e.deleted_on,
      );
      const { matches, unknownTriggers } = classifyExisting(
        existingTriggers,
        expectedTriggers(site, cfg.production_branch),
        {
          repo_id: site.repo_id,
          provider_account_id: cfg.provider.account_id,
        },
      );
      for (const { e, closest, diffs } of unknownTriggers) {
        const name = e.trigger_name ?? e.trigger_uuid ?? "sem nome";
        output(`  - gatilho "${name}": já existe, mas DIFERENTE do sites.json. Não mexo`);
        output(
          `      branches na conta: inclui ${JSON.stringify(e.branch_includes ?? [])}, exclui ${JSON.stringify(e.branch_excludes ?? [])}`,
        );
        for (const d of diffs) output(`      diferença do de ${closest.type}: ${d}`);
        pending.push(`${site.repo}: gatilho "${name}" não bate com o sites.json; nada foi escrito neste Worker`);
        counts.different++;
      }
      const missing = [];
      for (const g of expectedTriggers(site, cfg.production_branch)) {
        if (!requestedTypes.includes(g.type)) {
          if (matches.has(g.type)) printTrigger(g, "já existe, igual. Não é criado nem alterado por este script");
          continue;
        }
        if (matches.has(g.type)) {
          printTrigger(g, "já existe, igual. Nada a fazer");
          counts.exists++;
        } else if (unknownTriggers.length > 0) {
          printTrigger(g, "FALTA, mas não crio enquanto este Worker tiver gatilho diferente");
          counts.blocked++;
        } else {
          missing.push(g);
        }
      }
      if (missing.length === 0) continue;

      if (!op.apply) {
        output(`  - ligação do repositório ${cfg.provider.account_name}/${site.repo}: seria criada ou confirmada`);
        for (const g of missing) {
          printTrigger(g, "FALTA. Seria criado");
          counts.planned++;
        }
        continue;
      }

      if (!buildToken) {
        if (!env.CLOUDFLARE_BUILD_TOKEN_ID || !env.CLOUDFLARE_BUILD_TOKEN_SECRET) {
          output("ERRO: a conta não tem token de build. Crie um pelo painel (basta ligar um Worker ao Git uma vez)");
          output("ou informe CLOUDFLARE_BUILD_TOKEN_ID e CLOUDFLARE_BUILD_TOKEN_SECRET. Parei aqui.");
          return 1;
        }
        buildToken = (
          await api.call("POST", "/builds/tokens", {
            build_token_name: BUILD_TOKEN_NAME,
            build_token_secret: env.CLOUDFLARE_BUILD_TOKEN_SECRET,
            cloudflare_token_id: env.CLOUDFLARE_BUILD_TOKEN_ID,
          })
        ).result;
        output(`  token de build "${BUILD_TOKEN_NAME}" registrado.`);
      }
      const connection = (
        await api.call("PUT", "/builds/repos/connections", {
          provider_type: cfg.provider.type,
          provider_account_id: cfg.provider.account_id,
          provider_account_name: cfg.provider.account_name,
          repo_id: site.repo_id,
          repo_name: site.repo,
        })
      ).result;
      output(`  - ligação do repositório ${cfg.provider.account_name}/${site.repo}: confirmada`);
      for (const g of missing) {
        await api.call("POST", "/builds/triggers", {
          ...g.body,
          external_script_id: tag,
          build_token_uuid: buildToken.build_token_uuid,
          repo_connection_uuid: connection.repo_connection_uuid,
        });
        printTrigger(g, "CRIADO");
        counts.created++;
      }
    }
  } catch (e) {
    output(`ERRO: ${e.message}`);
    output(
      op.apply
        ? "Parei aqui. O que já foi criado continua criado; rode de novo para completar."
        : "Parei aqui. Simulação: nenhuma escrita foi feita.",
    );
    if (pending.length > 0) {
      output("Pendências achadas antes do erro:");
      for (const p of pending) output(`  - ${p}`);
    }
    return 1;
  }

  output("");
  output(
    `Resumo: ${selected.length} Workers; ${counts.exists} gatilhos de prévia já existiam, ` +
      (op.apply ? `${counts.created} criados` : `${counts.planned} seriam criados`) +
      `, ${counts.different} diferentes (${counts.blocked} não criados por isso)` +
      `, ${counts.missingWorker} Workers ausentes na conta.`,
  );
  if (!op.apply) output("Simulação: nenhuma escrita foi feita.");
  if (pending.length > 0) {
    output("Pendências:");
    for (const p of pending) output(`  - ${p}`);
    return 2;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
