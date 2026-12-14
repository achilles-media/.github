// Testes do ligar-builds.mjs com a API da Cloudflare simulada (fetch falso).
// Nenhum teste fala com a rede.
//
// Os testes de comportamento usam a configuração pequena e fixa abaixo (CFG).
// O sites.json de verdade só aparece nos dois primeiros testes, e ali toda
// contagem sai do próprio arquivo: um site novo não quebra nenhum teste.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { conferirFormato, executar, gatilhosDesejados, NUNCA_TOCAR, validarConfig } from "./ligar-builds.mjs";

const REAL = JSON.parse(readFileSync(new URL("../sites.json", import.meta.url), "utf8"));

const site = (repo, repo_id, extra = {}) => ({
  repo,
  repo_id,
  worker: repo,
  worker_confirmado: true,
  tipo: "A",
  lote: 1,
  pasta_raiz: "/",
  comando_build: "",
  comando_producao: "npx wrangler deploy",
  comando_previa: "npx wrangler versions upload",
  ...extra,
});

// 5 sites: 3 no lote 1 e 2 no lote 2; um de cada tipo; um com Worker de nome
// diferente do repositório; um com nome de Worker não confirmado.
const CFG = {
  provedor: { tipo: "github", conta_id: "7000", conta_nome: "org-teste" },
  branch_producao: "main",
  referencia_formato: "veredascafe",
  sites: [
    site("alfa", "101"),
    site("beta", "102", { tipo: "B", worker: "beta-worker" }),
    site("gama", "103", { tipo: "C", comando_build: "npx opennextjs-cloudflare build" }),
    site("delta", "104", { tipo: "D", lote: 2, comando_build: "npx wrangler pages functions build" }),
    site("epsilon", "105", { lote: 2, worker_confirmado: false }),
  ],
};
const LOTE_1 = ["alfa", "beta-worker", "gama"];

const TOKEN = "token-falso-de-teste-nao-e-segredo";
const CONTA = "0123456789abcdef0123456789abcdef";
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: CONTA };

// Conta simulada: guarda Workers, tokens de build, ligações e gatilhos em memória.
// `responder` deixa um teste trocar a resposta de uma chamada (para simular erro).
function contaFalsa({ cfg = CFG, workers, tokens, referencia = true, responder } = {}) {
  const nomes = workers ?? [...cfg.sites.map((s) => s.worker), ...NUNCA_TOCAR];
  const estado = {
    scripts: nomes.map((id) => ({ id, tag: `tag-${id}` })),
    tokens: tokens ?? [{ build_token_uuid: "bt-1", build_token_name: "Token do painel" }],
    conexoes: [],
    gatilhos: [],
    chamadas: [],
  };
  if (referencia) {
    estado.gatilhos.push({
      trigger_uuid: "g-vitor",
      external_script_id: "tag-veredascafe",
      branch_includes: ["main"],
      branch_excludes: [],
      build_command: "npx opennextjs-cloudflare build",
      deploy_command: "npx wrangler deploy",
      root_directory: "/",
      repo_connection: {
        provider_type: "github",
        provider_account_id: cfg.provedor.conta_id,
        repo_id: "999000111",
        repo_name: "veredascafe",
      },
    });
  }
  const resposta = (status, json) => new Response(JSON.stringify(json), { status });
  const ok = (result, extra = {}) => resposta(200, { success: true, errors: [], messages: [], result, ...extra });
  const erro = (status, code, message) => resposta(status, { success: false, errors: [{ code, message }] });
  // Como a API: o gatilho listado traz a ligação do repositório por extenso.
  const comLigacao = (g) => {
    if (g.repo_connection || !g.repo_connection_uuid) return g;
    const c = estado.conexoes.find((x) => x.repo_connection_uuid === g.repo_connection_uuid);
    return { ...g, repo_connection: c };
  };
  const fetch = async (url, init = {}) => {
    const metodo = init.method ?? "GET";
    const u = new URL(url);
    const caminho = u.pathname.replace(`/client/v4/accounts/${CONTA}`, "");
    const corpo = init.body ? JSON.parse(init.body) : undefined;
    estado.chamadas.push({ metodo, caminho, corpo, url, autorizacao: init.headers?.Authorization });
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return erro(403, 10000, "Authentication error");
    const trocada = responder?.({ metodo, caminho, corpo, erro });
    if (trocada) return trocada;
    if (metodo === "GET" && caminho === "/workers/scripts") return ok(estado.scripts);
    if (metodo === "GET" && caminho === "/builds/tokens") {
      return ok(estado.tokens, { result_info: { page: 1, total_pages: 1 } });
    }
    if (metodo === "POST" && caminho === "/builds/tokens") {
      const t = { build_token_uuid: `bt-${estado.tokens.length + 1}`, build_token_name: corpo.build_token_name };
      estado.tokens.push(t);
      return ok(t);
    }
    const m = caminho.match(/^\/builds\/workers\/([^/]+)\/triggers$/);
    if (metodo === "GET" && m) {
      return ok(estado.gatilhos.filter((g) => g.external_script_id === m[1]).map(comLigacao));
    }
    if (metodo === "PUT" && caminho === "/builds/repos/connections") {
      let c = estado.conexoes.find((x) => x.repo_id === corpo.repo_id);
      if (!c) {
        c = { ...corpo, repo_connection_uuid: `rc-${estado.conexoes.length + 1}` };
        estado.conexoes.push(c);
      }
      return ok(c);
    }
    if (metodo === "POST" && caminho === "/builds/triggers") {
      const g = { ...corpo, trigger_uuid: `g-${estado.gatilhos.length + 1}` };
      estado.gatilhos.push(g);
      return ok(g);
    }
    return erro(404, 404, "rota não simulada");
  };
  const escritas = () => estado.chamadas.filter((c) => c.metodo !== "GET");
  const gatilhosDe = (worker) => estado.gatilhos.filter((g) => g.external_script_id === `tag-${worker}`);
  // Um gatilho feito à mão no painel, igual ao de produção do site salvo o que vier em `extra`.
  const porGatilhoManual = (s, extra = {}) => {
    const g = {
      trigger_uuid: `g-manual-${estado.gatilhos.length + 1}`,
      trigger_name: "Feito no painel",
      external_script_id: `tag-${s.worker}`,
      branch_includes: ["main"],
      branch_excludes: [],
      build_command: s.comando_build,
      deploy_command: s.comando_producao,
      root_directory: s.pasta_raiz,
      repo_connection: {
        provider_type: "github",
        provider_account_id: cfg.provedor.conta_id,
        repo_id: s.repo_id,
        repo_name: s.repo,
      },
      ...extra,
    };
    estado.gatilhos.push(g);
    return g;
  };
  return { estado, fetch, escritas, gatilhosDe, porGatilhoManual };
}

// Roda o script com a configuração de teste. `cfg: null` usa o sites.json de verdade.
async function rodar(argv, { env = ENV, conta = contaFalsa(), cfg = CFG, lerArquivo } = {}) {
  const linhas = [];
  const ler = lerArquivo ?? (cfg ? () => JSON.stringify(cfg) : undefined);
  const codigo = await executar({
    argv,
    env,
    fetch: conta.fetch,
    saida: (l) => linhas.push(l),
    ...(ler ? { lerArquivo: ler } : {}),
  });
  return { codigo, texto: linhas.join("\n"), linhas, conta };
}

const contar = (texto, trecho) => texto.split(trecho).length - 1;
const ALFA = CFG.sites[0];
const APLICAR_ALFA = ["--aplicar", "--site", "alfa", "--gatilho", "todos"];

// ---------------------------------------------------------------------------
// O sites.json de verdade: só validação e contagens tiradas do próprio arquivo.
// ---------------------------------------------------------------------------

test("sites.json real: válido, sem repetição, sem os dois do Vitor", () => {
  const n = REAL.sites.length;
  assert.deepEqual(validarConfig(REAL), []);
  assert.ok(n > 0);
  assert.equal(new Set(REAL.sites.map((s) => s.repo)).size, n);
  assert.equal(new Set(REAL.sites.map((s) => s.worker)).size, n);
  assert.equal(new Set(REAL.sites.map((s) => s.repo_id)).size, n);
  for (const proibido of NUNCA_TOCAR) {
    assert.ok(!REAL.sites.some((s) => s.repo === proibido || s.worker === proibido));
  }
  assert.deepEqual(NUNCA_TOCAR, ["veredascafe", "cafeluziania"]);
});

test("sites.json real: a simulação sem token lista todos os Workers, sem chamar a API", async () => {
  const n = REAL.sites.length;
  const r = await rodar([], { env: {}, cfg: null });
  assert.equal(r.codigo, 0);
  assert.equal(r.conta.estado.chamadas.length, 0);
  for (const s of REAL.sites) assert.ok(r.texto.includes(`${s.repo} -> Worker ${s.worker}`), s.repo);
  assert.equal(contar(r.texto, " -> Worker "), n);
  assert.equal(contar(r.texto, "- produção (branch main):"), n);
  assert.equal(contar(r.texto, "- prévia (outras branches):"), n);
  assert.ok(r.texto.includes(`${n} Workers, ${2 * n} gatilhos no plano`));
});

test("um site novo e válido no sites.json não quebra nada", async () => {
  const maior = { ...REAL, sites: [...REAL.sites, site("cliente-novo", "424242", { lote: 1 })] };
  assert.deepEqual(validarConfig(maior), []);
  const r = await rodar([], { env: {}, cfg: maior });
  assert.equal(r.codigo, 0);
  assert.equal(contar(r.texto, " -> Worker "), REAL.sites.length + 1);
});

// ---------------------------------------------------------------------------
// Comportamento, com a configuração pequena.
// ---------------------------------------------------------------------------

test("gatilhos desejados: main publica, as outras branches sobem prévia", () => {
  const [producao, previa] = gatilhosDesejados(CFG.sites[2], "main");
  assert.deepEqual(producao.corpo.branch_includes, ["main"]);
  assert.deepEqual(producao.corpo.branch_excludes, []);
  assert.equal(producao.corpo.deploy_command, "npx wrangler deploy");
  assert.deepEqual(previa.corpo.branch_includes, ["*"]);
  assert.deepEqual(previa.corpo.branch_excludes, ["main"]);
  assert.equal(previa.corpo.deploy_command, "npx wrangler versions upload");
  assert.equal(previa.corpo.build_command, "npx opennextjs-cloudflare build");
});

test("simulação sem token: lista os Workers e os dois gatilhos de cada, sem chamar a API", async () => {
  const r = await rodar([], { env: {} });
  assert.equal(r.codigo, 0);
  assert.equal(r.conta.estado.chamadas.length, 0);
  assert.match(r.texto, /MODO: SIMULAÇÃO/);
  assert.ok(r.texto.includes("beta -> Worker beta-worker"));
  assert.equal(contar(r.texto, " -> Worker "), 5);
  assert.equal(contar(r.texto, "- produção (branch main):"), 5);
  assert.equal(contar(r.texto, "- prévia (outras branches):"), 5);
  assert.match(r.texto, /5 Workers, 10 gatilhos no plano/);
  assert.equal(contar(r.texto, "[nome do Worker não confirmado pelo código]"), 1);
});

test("simulação com token: lista os dois gatilhos de cada Worker, com zero chamada de escrita", async () => {
  const r = await rodar([]);
  assert.equal(r.codigo, 0);
  assert.equal(contar(r.texto, " -> Worker "), 5);
  assert.equal(contar(r.texto, "- produção (branch main): FALTA. Seria criado"), 5);
  assert.equal(contar(r.texto, "- prévia (outras branches): FALTA. Seria criado"), 5);
  assert.equal(contar(r.texto, "publicação: npx wrangler deploy"), 5);
  assert.equal(contar(r.texto, "publicação: npx wrangler versions upload"), 5);
  assert.equal(contar(r.texto, "build: npx opennextjs-cloudflare build"), 2);
  assert.match(r.texto, /10 seriam criados/);
  assert.match(r.texto, /nenhuma escrita foi feita/);
  assert.ok(r.conta.estado.chamadas.length > 5);
  assert.deepEqual(r.conta.escritas(), []);
  assert.equal(r.conta.estado.gatilhos.length, 1); // só o do Vitor, que já existia
});

test("--aplicar duas vezes no mesmo site não duplica gatilho", async () => {
  const conta = contaFalsa();

  const primeira = await rodar(APLICAR_ALFA, { conta });
  assert.equal(primeira.codigo, 0);
  assert.equal(conta.gatilhosDe("alfa").length, 2);
  assert.deepEqual(
    conta.escritas().map((c) => `${c.metodo} ${c.caminho}`),
    ["PUT /builds/repos/connections", "POST /builds/triggers", "POST /builds/triggers"],
  );
  assert.equal(contar(primeira.texto, "CRIADO"), 2);

  const antes = conta.escritas().length;
  const segunda = await rodar(APLICAR_ALFA, { conta });
  assert.equal(segunda.codigo, 0);
  assert.equal(conta.escritas().length, antes, "a segunda rodada não pode escrever nada");
  assert.equal(conta.gatilhosDe("alfa").length, 2);
  assert.equal(conta.estado.conexoes.length, 1);
  assert.equal(contar(segunda.texto, "já existe, igual. Nada a fazer"), 2);
  assert.equal(contar(segunda.texto, "CRIADO"), 0);

  const terceira = await rodar([], { conta });
  assert.match(terceira.texto, /2 gatilhos já existiam, 8 seriam criados/);
});

test("o gatilho criado leva a tag do Worker, a ligação do repositório e o token de build", async () => {
  const conta = contaFalsa();
  await rodar(["--aplicar", "--site", "beta", "--gatilho", "todos"], { conta });
  const [put, post] = conta.escritas();
  assert.deepEqual(put.corpo, {
    provider_type: "github",
    provider_account_id: "7000",
    provider_account_name: "org-teste",
    repo_id: "102",
    repo_name: "beta",
  });
  assert.equal(post.corpo.external_script_id, "tag-beta-worker");
  assert.equal(post.corpo.build_token_uuid, "bt-1");
  assert.equal(post.corpo.repo_connection_uuid, "rc-1");
  const obrigatorios = [
    "external_script_id",
    "build_token_uuid",
    "trigger_name",
    "build_command",
    "deploy_command",
    "root_directory",
    "branch_includes",
    "branch_excludes",
    "path_includes",
    "path_excludes",
    "repo_connection_uuid",
  ];
  for (const campo of obrigatorios) assert.ok(campo in post.corpo, campo);
});

test("lote 1 só com o gatilho de prévia; depois a produção de um site", async () => {
  const conta = contaFalsa();
  const r = await rodar(["--aplicar", "--lote", "1", "--gatilho", "previa"], { conta });
  assert.equal(r.codigo, 0);
  const criados = conta.estado.gatilhos.filter((g) => g.trigger_uuid !== "g-vitor");
  assert.equal(criados.length, LOTE_1.length);
  for (const g of criados) {
    assert.deepEqual(g.branch_excludes, ["main"]);
    assert.equal(g.deploy_command, "npx wrangler versions upload");
  }
  assert.deepEqual(criados.map((g) => g.external_script_id).sort(), LOTE_1.map((n) => `tag-${n}`).sort());
  assert.ok(!r.texto.includes("produção (branch main)"));

  const r2 = await rodar(["--aplicar", "--site", "alfa", "--gatilho", "producao"], { conta });
  assert.equal(r2.codigo, 0);
  assert.equal(conta.gatilhosDe("alfa").length, 2);
  assert.equal(conta.estado.gatilhos.length, 1 + LOTE_1.length + 1);
});

test("Veredas e Café Luziânia: recusados pelo filtro e pelo sites.json, e nunca recebem escrita", async () => {
  for (const nome of NUNCA_TOCAR) {
    const r = await rodar(["--aplicar", "--site", nome, "--gatilho", "todos"]);
    assert.equal(r.codigo, 1);
    assert.match(r.texto, /nunca é tocado/);
    assert.equal(r.conta.estado.chamadas.length, 0);
  }
  const comVitor = { ...CFG, sites: [...CFG.sites, site("veredascafe", "1")] };
  const r = await rodar([], { cfg: comVitor });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /nunca é tocado/);
  assert.equal(r.conta.estado.chamadas.length, 0);

  const conta = contaFalsa();
  for (const lote of [1, 2]) {
    await rodar(["--aplicar", "--lote", String(lote), "--gatilho", "todos"], { conta });
  }
  assert.equal(conta.estado.gatilhos.length, 1 + 2 * CFG.sites.length);
  assert.equal(conta.gatilhosDe("veredascafe").length, 1);
  assert.equal(conta.gatilhosDe("cafeluziania").length, 0);
  for (const c of conta.escritas()) {
    const alvo = JSON.stringify(c.corpo);
    assert.ok(!alvo.includes("veredascafe") && !alvo.includes("cafeluziania"));
  }
});

test("uso errado é recusado sem chamar a API", async () => {
  const casos = [
    [["--aplicar", "--gatilho", "todos"], ENV, /exige --site ou --lote/],
    [["--aplicar", "--site", "alfa"], ENV, /exige --gatilho/],
    [["--aplicar", "--site", "alfa", "--gatilho", "previa"], {}, /CLOUDFLARE_API_TOKEN/],
    [["--site", "nao-existe"], ENV, /não está no sites.json/],
    [["--apply"], ENV, /opção desconhecida/],
    [["--gatilho", "tudo"], ENV, /aceita previa, producao ou todos/],
    [["--lote", "99"], ENV, /nenhum site com esse filtro/],
  ];
  for (const [argv, env, esperado] of casos) {
    const r = await rodar(argv, { env });
    assert.equal(r.codigo, 1, argv.join(" "));
    assert.match(r.texto, esperado);
    assert.equal(r.conta.estado.chamadas.length, 0, argv.join(" "));
  }
});

test("o token nunca aparece na saída, nem em erro da API", async () => {
  const sim = await rodar([]);
  assert.ok(!sim.texto.includes(TOKEN));
  const apl = await rodar(["--aplicar", "--lote", "1", "--gatilho", "todos"]);
  assert.ok(!apl.texto.includes(TOKEN));
  assert.ok(apl.conta.estado.chamadas.every((c) => c.autorizacao === `Bearer ${TOKEN}`));

  const recusado = await rodar([], { env: { ...ENV, CLOUDFLARE_API_TOKEN: "outro-token-errado" } });
  assert.equal(recusado.codigo, 1);
  assert.ok(!recusado.texto.includes("outro-token-errado"));
  assert.match(recusado.texto, /Authentication error/);
});

test("Worker que ainda não existe na conta: avisa, não escreve e sai com pendência", async () => {
  const conta = contaFalsa({ workers: ["alfa", "beta-worker", ...NUNCA_TOCAR] });
  const r = await rodar(["--aplicar", "--lote", "1", "--gatilho", "previa"], { conta });
  assert.equal(r.codigo, 2);
  assert.match(r.texto, /gama: Worker gama não existe na conta/);
  assert.equal(conta.estado.gatilhos.length, 1 + 2);
  assert.equal(conta.gatilhosDe("gama").length, 0);
});

test("identificadores do GitHub em formato diferente do da conta: para antes de escrever", async () => {
  const conta = contaFalsa();
  conta.estado.gatilhos[0].repo_connection.provider_account_id = "org-teste";
  conta.estado.gatilhos[0].repo_connection.repo_id = "veredascafe";
  const r = await rodar(["--aplicar", "--site", "alfa", "--gatilho", "previa"], { conta });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /não batem com os da conta/);
  assert.deepEqual(conta.escritas(), []);
});

test("sem gatilho de referência: só aplica com --pular-conferencia", async () => {
  const conta = contaFalsa({ referencia: false });
  const args = ["--aplicar", "--site", "alfa", "--gatilho", "previa"];
  const r = await rodar(args, { conta });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /--pular-conferencia/);
  assert.deepEqual(conta.escritas(), []);
  const r2 = await rodar([...args, "--pular-conferencia"], { conta });
  assert.equal(r2.codigo, 0);
  assert.equal(conta.gatilhosDe("alfa").length, 1);
});

test("token de build: usa o que existe; sem nenhum, só cria com id e segredo no ambiente", async () => {
  const args = ["--aplicar", "--site", "alfa", "--gatilho", "previa"];
  const semToken = contaFalsa({ tokens: [] });
  const r = await rodar(args, { conta: semToken });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /não tem token de build/);
  assert.deepEqual(semToken.escritas(), []);

  const segredo = "segredo-falso-de-teste";
  const r2 = await rodar(args, {
    conta: semToken,
    env: { ...ENV, CLOUDFLARE_BUILD_TOKEN_ID: "id-1", CLOUDFLARE_BUILD_TOKEN_SECRET: segredo },
  });
  assert.equal(r2.codigo, 0);
  assert.ok(!r2.texto.includes(segredo));
  assert.equal(semToken.escritas()[0].caminho, "/builds/tokens");
  assert.equal(semToken.gatilhosDe("alfa")[0].build_token_uuid, "bt-1");

  const dois = contaFalsa({
    tokens: [
      { build_token_uuid: "bt-a", build_token_name: "A" },
      { build_token_uuid: "bt-b", build_token_name: "B" },
    ],
  });
  const r3 = await rodar(args, { conta: dois });
  assert.equal(r3.codigo, 1);
  assert.match(r3.texto, /CLOUDFLARE_BUILD_TOKEN_NAME/);
  const r4 = await rodar(args, { conta: dois, env: { ...ENV, CLOUDFLARE_BUILD_TOKEN_NAME: "B" } });
  assert.equal(r4.codigo, 0);
  assert.equal(dois.gatilhosDe("alfa")[0].build_token_uuid, "bt-b");
});

// ---------------------------------------------------------------------------
// Achado 1 da revisão: gatilho existente comparado também por branches e repositório.
// Regra: se algum gatilho do Worker não bate com um dos dois desejados, nada é
// escrito nesse Worker, ele vira pendência e o script sai com código diferente de 0.
// ---------------------------------------------------------------------------

async function esperaWorkerIntocado(conta, argv = APLICAR_ALFA) {
  const antes = conta.gatilhosDe("alfa").length;
  const r = await rodar(argv, { conta });
  assert.notEqual(r.codigo, 0);
  assert.equal(r.codigo, 2);
  assert.deepEqual(conta.escritas(), [], "não pode haver escrita");
  assert.equal(conta.gatilhosDe("alfa").length, antes);
  assert.match(r.texto, /DIFERENTE do sites.json. Não mexo/);
  assert.match(r.texto, /Pendências:\n {2}- alfa: gatilho "Feito no painel" não bate com o sites.json/);
  assert.equal(contar(r.texto, "CRIADO"), 0);
  return r;
}

test("achado 1: gatilho de todas as branches feito no painel não recebe outros por cima", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA, { branch_includes: ["*"], branch_excludes: [] });
  const r = await esperaWorkerIntocado(conta);
  assert.match(r.texto, /branch_includes: na conta \["\*"\]/);
  assert.equal(contar(r.texto, "FALTA, mas não crio"), 2);
});

test("achado 1: prévia com outra lista de branches não passa como igual", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA, {
    branch_includes: ["develop"],
    branch_excludes: ["main"],
    deploy_command: ALFA.comando_previa,
  });
  const r = await esperaWorkerIntocado(conta, ["--aplicar", "--site", "alfa", "--gatilho", "previa"]);
  assert.ok(!r.texto.includes("já existe, igual"));
  assert.match(r.texto, /branch_includes: na conta \["develop"\], no sites.json \["\*"\]/);
});

test("achado 1: gatilho ligado a outro repositório ou a outra conta do GitHub não passa como igual", async () => {
  const outroRepo = contaFalsa();
  outroRepo.porGatilhoManual(ALFA, {
    repo_connection: { provider_type: "github", provider_account_id: "7000", repo_id: "102", repo_name: "beta" },
  });
  const r = await esperaWorkerIntocado(outroRepo);
  assert.match(r.texto, /repo_id: na conta "102", no sites.json "101"/);

  const outraConta = contaFalsa();
  outraConta.porGatilhoManual(ALFA, {
    repo_connection: { provider_type: "github", provider_account_id: "8888", repo_id: "101", repo_name: "alfa" },
  });
  const r2 = await esperaWorkerIntocado(outraConta);
  assert.match(r2.texto, /provider_account_id: na conta "8888", no sites.json "7000"/);
});

test("achado 1: gatilho com comando diferente trava o Worker inteiro (nem a prévia é criada)", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA, { deploy_command: "npx wrangler deploy --minify" });
  const r = await esperaWorkerIntocado(conta);
  assert.match(r.texto, /deploy_command: na conta "npx wrangler deploy --minify"/);
  assert.equal(conta.gatilhosDe("alfa")[0].deploy_command, "npx wrangler deploy --minify");
});

test("achado 1: a simulação também acusa o gatilho estranho e sai com pendência", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA, { branch_includes: ["*"], branch_excludes: [] });
  const r = await rodar(["--site", "alfa"], { conta });
  assert.equal(r.codigo, 2);
  assert.ok(!r.texto.includes("Seria criado"));
  assert.match(r.texto, /0 seriam criados, 1 diferentes \(2 não criados por isso\)/);
});

test("achado 1: gatilho igual feito no painel é reconhecido; só o que falta é criado", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA); // igual ao de produção, com as listas em outra ordem não importa
  const r = await rodar(APLICAR_ALFA, { conta });
  assert.equal(r.codigo, 0);
  assert.equal(contar(r.texto, "já existe, igual. Nada a fazer"), 1);
  assert.equal(contar(r.texto, "CRIADO"), 1);
  assert.equal(conta.gatilhosDe("alfa").length, 2);
  assert.deepEqual(conta.gatilhosDe("alfa")[1].branch_excludes, ["main"]);
});

test("achado 1: dois gatilhos iguais no mesmo Worker viram pendência", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA);
  conta.porGatilhoManual(ALFA);
  const r = await esperaWorkerIntocado(conta);
  assert.match(r.texto, /repetido/);
});

test("gatilho apagado (deleted_on) não conta como existente", async () => {
  const conta = contaFalsa();
  conta.porGatilhoManual(ALFA, { branch_includes: ["*"], deleted_on: "2026-11-01T10:00:00Z" });
  const r = await rodar(APLICAR_ALFA, { conta });
  assert.equal(r.codigo, 0);
  assert.equal(contar(r.texto, "CRIADO"), 2);
  assert.equal(conta.gatilhosDe("alfa").filter((g) => !g.deleted_on).length, 2);
});

// ---------------------------------------------------------------------------
// Achado 2: validação do sites.json e conferência de formato de cada site selecionado.
// ---------------------------------------------------------------------------

test("achado 2: validarConfig recusa repo_id não numérico, tipo fora de A a D e lote menor que 1", () => {
  const com = (extra) => ({ ...CFG, sites: [ALFA, { ...CFG.sites[1], ...extra }] });
  assert.deepEqual(validarConfig(CFG), []);
  assert.match(validarConfig(com({ repo_id: "org-teste/beta" })).join("\n"), /beta: repo_id precisa ser o id numérico/);
  assert.match(validarConfig(com({ repo_id: "12a" })).join("\n"), /beta: repo_id/);
  assert.match(validarConfig(com({ tipo: undefined })).join("\n"), /beta: tipo precisa ser A, B, C, D/);
  assert.match(validarConfig(com({ tipo: "E" })).join("\n"), /beta: tipo/);
  assert.match(validarConfig(com({ lote: 0 })).join("\n"), /beta: lote precisa ser um número inteiro a partir de 1/);
  assert.match(validarConfig(com({ lote: -1 })).join("\n"), /beta: lote/);
  assert.match(validarConfig(com({ lote: 1.5 })).join("\n"), /beta: lote/);
});

test("achado 2: repo_id errado num site que não é o primeiro para o script antes de qualquer chamada", async () => {
  const cfg = { ...CFG, sites: [ALFA, { ...CFG.sites[1], repo_id: "org-teste/beta" }] };
  const r = await rodar(["--aplicar", "--site", "beta", "--gatilho", "todos"], { cfg });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /sites.json inválido/);
  assert.match(r.texto, /beta: repo_id/);
  assert.equal(r.conta.estado.chamadas.length, 0);
});

test("achado 2: a conferência de formato olha cada site selecionado, não só o primeiro", async () => {
  const api = {
    chamar: async () => ({
      result: [{ repo_connection: { provider_type: "github", provider_account_id: "7000", repo_id: "999" } }],
    }),
  };
  const tags = new Map([["veredascafe", "tag-veredascafe"]]);
  const beta = { ...CFG.sites[1], repo_id: "org-teste/beta" };
  const cfg = { ...CFG, sites: [ALFA, beta] };
  assert.deepEqual(await conferirFormato({ api, cfg, tags, selecionados: [ALFA] }), { ok: true, ref: "veredascafe" });
  const r = await conferirFormato({ api, cfg, tags, selecionados: [ALFA, beta] });
  assert.equal(r.ok, false);
  assert.match(r.problemas.join("\n"), /beta "org-teste\/beta"/);
  assert.ok(!r.problemas.join("\n").includes("alfa"));
});

// ---------------------------------------------------------------------------
// Menores.
// ---------------------------------------------------------------------------

test("token com quebra de linha ou espaço é recusado sem aparecer na saída e sem chamada", async () => {
  for (const ruim of ["cfut_TOKEN-FICTICIO\nSEGUNDA-LINHA-FICTICIA", "token com espaco"]) {
    const r = await rodar(["--site", "alfa"], { env: { ...ENV, CLOUDFLARE_API_TOKEN: ruim } });
    assert.equal(r.codigo, 1);
    assert.match(r.texto, /CLOUDFLARE_API_TOKEN tem caractere inesperado/);
    for (const pedaco of ruim.split(/\s+/)) assert.ok(!r.texto.includes(pedaco), pedaco);
    assert.equal(r.conta.estado.chamadas.length, 0);
  }
});

test("CLOUDFLARE_ACCOUNT_ID fora do formato (por exemplo, trocado com o token) é recusado sem chamada", async () => {
  const trocado = { CLOUDFLARE_API_TOKEN: CONTA, CLOUDFLARE_ACCOUNT_ID: TOKEN };
  const r = await rodar(["--site", "alfa"], { env: trocado });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /CLOUDFLARE_ACCOUNT_ID precisa ter 32 caracteres/);
  assert.ok(!r.texto.includes(TOKEN));
  assert.equal(r.conta.estado.chamadas.length, 0);
});

test("segredo de build ecoado numa mensagem de erro da API sai mascarado", async () => {
  const segredo = "segredo-falso-de-teste";
  const conta = contaFalsa({
    tokens: [],
    responder: ({ metodo, caminho, corpo, erro }) =>
      metodo === "POST" && caminho === "/builds/tokens"
        ? erro(400, 7003, `invalid build_token_secret: ${corpo.build_token_secret} (Bearer ${TOKEN})`)
        : undefined,
  });
  const r = await rodar(["--aplicar", "--site", "alfa", "--gatilho", "previa"], {
    conta,
    env: { ...ENV, CLOUDFLARE_BUILD_TOKEN_ID: "id-1", CLOUDFLARE_BUILD_TOKEN_SECRET: segredo },
  });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /invalid build_token_secret: \*\*\*/);
  assert.ok(!r.texto.includes(segredo));
  assert.ok(!r.texto.includes(TOKEN));
});

test("erro da API no meio: as pendências já achadas aparecem; a simulação não fala em coisa criada", async () => {
  const quebraNoBeta = () =>
    contaFalsa({
      workers: ["beta-worker", "gama", ...NUNCA_TOCAR], // sem o alfa: pendência antes do erro
      responder: ({ caminho, erro }) =>
        caminho === "/builds/workers/tag-beta-worker/triggers" ? erro(403, 10000, "Forbidden") : undefined,
    });

  const sim = await rodar(["--lote", "1"], { conta: quebraNoBeta() });
  assert.equal(sim.codigo, 1);
  assert.match(sim.texto, /ERRO: API GET .*HTTP 403/);
  assert.match(sim.texto, /Pendências achadas antes do erro:\n {2}- alfa: Worker alfa não existe na conta/);
  assert.ok(!sim.texto.includes("já foi criado"));
  assert.match(sim.texto, /Simulação: nenhuma escrita foi feita/);

  const apl = await rodar(["--aplicar", "--lote", "1", "--gatilho", "previa"], { conta: quebraNoBeta() });
  assert.equal(apl.codigo, 1);
  assert.match(apl.texto, /O que já foi criado continua criado/);
  assert.match(apl.texto, /Pendências achadas antes do erro:/);
});

test("--lote, --gatilho e --sites-json repetidos são recusados sem chamar a API", async () => {
  const casos = [
    ["--aplicar", "--lote", "1", "--gatilho", "previa", "--lote", "2"],
    ["--aplicar", "--lote", "1", "--gatilho", "previa", "--gatilho", "producao"],
    ["--sites-json", "a.json", "--sites-json", "b.json"],
  ];
  for (const argv of casos) {
    const r = await rodar(argv);
    assert.equal(r.codigo, 1, argv.join(" "));
    assert.match(r.texto, /só pode aparecer uma vez/);
    assert.equal(r.conta.estado.chamadas.length, 0);
  }
});

test("sites.json quebrado ou ilegível: erro em português, com o nome do arquivo", async () => {
  const quebrado = await rodar(["--sites-json", "meu.json"], { lerArquivo: () => "{ isto não é json" });
  assert.equal(quebrado.codigo, 1);
  assert.match(quebrado.texto, /ERRO: meu.json não é um JSON válido/);

  const pasta = await rodar(["--sites-json", "uma-pasta"], {
    lerArquivo: () => {
      throw Object.assign(new Error("EISDIR: illegal operation on a directory, read"), { code: "EISDIR" });
    },
  });
  assert.equal(pasta.codigo, 1);
  assert.match(pasta.texto, /ERRO: não consegui ler uma-pasta \(EISDIR\)/);
  assert.equal(pasta.conta.estado.chamadas.length, 0);
});
