// Testes do ligar-builds.mjs com a API da Cloudflare simulada (fetch falso).
// Nenhum teste fala com a rede.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { executar, gatilhosDesejados, NUNCA_TOCAR, validarConfig } from "./ligar-builds.mjs";

const CFG = JSON.parse(readFileSync(new URL("../sites.json", import.meta.url), "utf8"));
const TOKEN = "token-falso-de-teste-nao-e-segredo";
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: "conta-teste" };
const LOTE_1 = ["aamiagro", "helensoares", "drrodrigo", "altasafradrones", "gate-english"];

// Conta simulada: guarda Workers, tokens de build, ligações e gatilhos em memória.
function contaFalsa({ workers, tokens, referencia = true } = {}) {
  const nomes = workers ?? [...CFG.sites.map((s) => s.worker), ...NUNCA_TOCAR];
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
        provider_account_id: CFG.provedor.conta_id,
        repo_id: "999000111",
        repo_name: "veredascafe",
      },
    });
  }
  const ok = (result, extra = {}) =>
    new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), {
      status: 200,
    });
  const fetch = async (url, init = {}) => {
    const metodo = init.method ?? "GET";
    const u = new URL(url);
    const caminho = u.pathname.replace("/client/v4/accounts/conta-teste", "");
    const corpo = init.body ? JSON.parse(init.body) : undefined;
    estado.chamadas.push({ metodo, caminho, corpo, autorizacao: init.headers?.Authorization });
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) {
      return new Response(
        JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }),
        { status: 403 },
      );
    }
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
    if (metodo === "GET" && m) return ok(estado.gatilhos.filter((g) => g.external_script_id === m[1]));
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
    return new Response(JSON.stringify({ success: false, errors: [{ code: 404, message: "rota não simulada" }] }), {
      status: 404,
    });
  };
  const escritas = () => estado.chamadas.filter((c) => c.metodo !== "GET");
  const gatilhosDe = (worker) => estado.gatilhos.filter((g) => g.external_script_id === `tag-${worker}`);
  return { estado, fetch, escritas, gatilhosDe };
}

async function rodar(argv, { env = ENV, conta = contaFalsa(), lerArquivo } = {}) {
  const linhas = [];
  const codigo = await executar({
    argv,
    env,
    fetch: conta.fetch,
    saida: (l) => linhas.push(l),
    ...(lerArquivo ? { lerArquivo } : {}),
  });
  return { codigo, texto: linhas.join("\n"), linhas, conta };
}

const contar = (texto, trecho) => texto.split(trecho).length - 1;

test("sites.json: 52 Workers, sem repetição, sem os dois do Vitor", () => {
  assert.deepEqual(validarConfig(CFG), []);
  assert.equal(CFG.sites.length, 52);
  assert.equal(new Set(CFG.sites.map((s) => s.repo)).size, 52);
  assert.equal(new Set(CFG.sites.map((s) => s.worker)).size, 52);
  assert.equal(new Set(CFG.sites.map((s) => s.repo_id)).size, 52);
  for (const proibido of NUNCA_TOCAR) {
    assert.ok(!CFG.sites.some((s) => s.repo === proibido || s.worker === proibido));
  }
  assert.deepEqual(NUNCA_TOCAR, ["veredascafe", "cafeluziania"]);
});

test("sites.json: nomes de Worker diferentes do repositório", () => {
  const worker = (repo) => CFG.sites.find((s) => s.repo === repo).worker;
  assert.equal(worker("leonidiobouc"), "leonidioboucas");
  assert.equal(worker("thuanyferreira"), "thuany-ferreira");
  assert.equal(worker("gestao-fazendaferreira"), "fazenda-ferreira");
  const diferentes = CFG.sites.filter((s) => s.repo !== s.worker).map((s) => s.repo);
  assert.deepEqual(diferentes.sort(), ["gestao-fazendaferreira", "leonidiobouc", "thuanyferreira"]);
});

test("sites.json: lotes da seção 6 e comandos", () => {
  assert.deepEqual(CFG.sites.filter((s) => s.lote === 1).map((s) => s.repo).sort(), [...LOTE_1].sort());
  for (const s of CFG.sites) {
    assert.ok(s.lote >= 1 && s.lote <= 11, s.repo);
    assert.equal(s.comando_producao, "npx wrangler deploy", s.repo);
    assert.equal(s.comando_previa, "npx wrangler versions upload", s.repo);
    assert.equal(s.pasta_raiz, "/", s.repo);
    assert.match(s.repo_id, /^\d+$/, s.repo);
    if (s.tipo === "C") assert.equal(s.comando_build, "npx opennextjs-cloudflare build", s.repo);
    if (s.tipo === "A" || s.tipo === "B") assert.equal(s.comando_build, "", s.repo);
  }
  assert.deepEqual(CFG.sites.filter((s) => s.tipo === "C").map((s) => s.repo).sort(), ["gate-english", "ispeak-connection"]);
  assert.equal(CFG.sites.filter((s) => !s.worker_confirmado).length, 19);
});

test("gatilhos desejados: main publica, as outras branches sobem prévia", () => {
  const [producao, previa] = gatilhosDesejados(CFG.sites.find((s) => s.repo === "gate-english"), "main");
  assert.deepEqual(producao.corpo.branch_includes, ["main"]);
  assert.deepEqual(producao.corpo.branch_excludes, []);
  assert.equal(producao.corpo.deploy_command, "npx wrangler deploy");
  assert.deepEqual(previa.corpo.branch_includes, ["*"]);
  assert.deepEqual(previa.corpo.branch_excludes, ["main"]);
  assert.equal(previa.corpo.deploy_command, "npx wrangler versions upload");
  assert.equal(previa.corpo.build_command, "npx opennextjs-cloudflare build");
});

test("simulação sem token: lista os 52 Workers e os dois gatilhos de cada, sem chamar a API", async () => {
  const r = await rodar([], { env: {} });
  assert.equal(r.codigo, 0);
  assert.equal(r.conta.estado.chamadas.length, 0);
  assert.match(r.texto, /MODO: SIMULAÇÃO/);
  for (const s of CFG.sites) assert.ok(r.texto.includes(`${s.repo} -> Worker ${s.worker}`), s.repo);
  assert.equal(contar(r.texto, " -> Worker "), 52);
  assert.equal(contar(r.texto, "- produção (branch main):"), 52);
  assert.equal(contar(r.texto, "- prévia (outras branches):"), 52);
  assert.match(r.texto, /52 Workers, 104 gatilhos no plano/);
});

test("simulação com token: lista os 52 e os dois gatilhos de cada, com zero chamada de escrita", async () => {
  const r = await rodar([]);
  assert.equal(r.codigo, 0);
  assert.equal(contar(r.texto, " -> Worker "), 52);
  assert.equal(contar(r.texto, "- produção (branch main): FALTA. Seria criado"), 52);
  assert.equal(contar(r.texto, "- prévia (outras branches): FALTA. Seria criado"), 52);
  assert.equal(contar(r.texto, "publicação: npx wrangler deploy"), 52);
  assert.equal(contar(r.texto, "publicação: npx wrangler versions upload"), 52);
  assert.equal(contar(r.texto, "build: npx opennextjs-cloudflare build"), 4);
  assert.match(r.texto, /104 seriam criados/);
  assert.match(r.texto, /nenhuma escrita foi feita/);
  assert.ok(r.conta.estado.chamadas.length > 52);
  assert.deepEqual(r.conta.escritas(), []);
  assert.ok(r.conta.estado.chamadas.every((c) => c.metodo === "GET"));
  assert.equal(r.conta.estado.gatilhos.length, 1); // só o do Vitor, que já existia
});

test("--aplicar duas vezes no mesmo site não duplica gatilho", async () => {
  const conta = contaFalsa();
  const args = ["--aplicar", "--site", "aamiagro", "--gatilho", "todos"];

  const primeira = await rodar(args, { conta });
  assert.equal(primeira.codigo, 0);
  assert.equal(conta.gatilhosDe("aamiagro").length, 2);
  assert.deepEqual(
    conta.escritas().map((c) => `${c.metodo} ${c.caminho}`),
    ["PUT /builds/repos/connections", "POST /builds/triggers", "POST /builds/triggers"],
  );
  assert.equal(contar(primeira.texto, "CRIADO"), 2);

  const antes = conta.escritas().length;
  const segunda = await rodar(args, { conta });
  assert.equal(segunda.codigo, 0);
  assert.equal(conta.escritas().length, antes, "a segunda rodada não pode escrever nada");
  assert.equal(conta.gatilhosDe("aamiagro").length, 2);
  assert.equal(conta.estado.conexoes.length, 1);
  assert.equal(contar(segunda.texto, "já existe, igual. Nada a fazer"), 2);
  assert.equal(contar(segunda.texto, "CRIADO"), 0);

  const terceira = await rodar([], { conta });
  assert.match(terceira.texto, /2 gatilhos já existiam, 102 seriam criados/);
});

test("o gatilho criado leva a tag do Worker, a ligação do repositório e o token de build", async () => {
  const conta = contaFalsa();
  await rodar(["--aplicar", "--site", "leonidiobouc", "--gatilho", "todos"], { conta });
  const site = CFG.sites.find((s) => s.repo === "leonidiobouc");
  const [put, post] = conta.escritas();
  assert.deepEqual(put.corpo, {
    provider_type: "github",
    provider_account_id: CFG.provedor.conta_id,
    provider_account_name: CFG.provedor.conta_nome,
    repo_id: site.repo_id,
    repo_name: "leonidiobouc",
  });
  assert.equal(post.corpo.external_script_id, "tag-leonidioboucas");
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
  assert.equal(criados.length, 5);
  for (const g of criados) {
    assert.deepEqual(g.branch_excludes, ["main"]);
    assert.equal(g.deploy_command, "npx wrangler versions upload");
  }
  assert.deepEqual(criados.map((g) => g.external_script_id).sort(), LOTE_1.map((n) => `tag-${n}`).sort());
  assert.ok(!r.texto.includes("produção (branch main)"));

  await rodar(["--aplicar", "--site", "aamiagro", "--gatilho", "producao"], { conta });
  assert.equal(conta.gatilhosDe("aamiagro").length, 2);
  assert.equal(conta.estado.gatilhos.length, 1 + 6);
});

test("Veredas e Café Luziânia: recusados pelo filtro e pelo sites.json, e nunca recebem escrita", async () => {
  for (const nome of NUNCA_TOCAR) {
    const r = await rodar(["--aplicar", "--site", nome, "--gatilho", "todos"]);
    assert.equal(r.codigo, 1);
    assert.match(r.texto, /nunca é tocado/);
    assert.equal(r.conta.estado.chamadas.length, 0);
  }
  const comVitor = { ...CFG, sites: [...CFG.sites, { ...CFG.sites[0], repo: "veredascafe", worker: "veredascafe", repo_id: "1" }] };
  const r = await rodar([], { lerArquivo: () => JSON.stringify(comVitor) });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /nunca é tocado/);
  assert.equal(r.conta.estado.chamadas.length, 0);

  const conta = contaFalsa();
  for (let lote = 1; lote <= 11; lote++) {
    await rodar(["--aplicar", "--lote", String(lote), "--gatilho", "todos"], { conta });
  }
  assert.equal(conta.estado.gatilhos.length, 1 + 104);
  assert.equal(conta.gatilhosDe("veredascafe").length, 1);
  assert.equal(conta.gatilhosDe("cafeluziania").length, 0);
  for (const c of conta.escritas()) {
    const alvo = JSON.stringify(c.corpo);
    assert.ok(!alvo.includes("veredascafe") && !alvo.includes("cafeluziania"));
  }
});

test("--aplicar sem filtro, sem --gatilho ou sem token é recusado sem chamar a API", async () => {
  const casos = [
    [["--aplicar", "--gatilho", "todos"], ENV, /exige --site ou --lote/],
    [["--aplicar", "--site", "aamiagro"], ENV, /exige --gatilho/],
    [["--aplicar", "--site", "aamiagro", "--gatilho", "previa"], {}, /CLOUDFLARE_API_TOKEN/],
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

  const conta = contaFalsa();
  const recusado = await executar({
    argv: [],
    env: { ...ENV, CLOUDFLARE_API_TOKEN: "outro-token-errado" },
    fetch: conta.fetch,
    saida: (l) => assert.ok(!l.includes("outro-token-errado"), l),
  });
  assert.equal(recusado, 1);
});

test("Worker que ainda não existe na conta: avisa, não escreve e sai com pendência", async () => {
  const semAlta = CFG.sites.map((s) => s.worker).filter((w) => w !== "altasafradrones");
  const conta = contaFalsa({ workers: [...semAlta, ...NUNCA_TOCAR] });
  const r = await rodar(["--aplicar", "--lote", "1", "--gatilho", "previa"], { conta });
  assert.equal(r.codigo, 2);
  assert.match(r.texto, /altasafradrones: Worker altasafradrones não existe na conta/);
  assert.equal(conta.estado.gatilhos.length, 1 + 4);
  assert.equal(conta.gatilhosDe("altasafradrones").length, 0);
});

test("gatilho que já existe com comando diferente não é alterado nem duplicado", async () => {
  const conta = contaFalsa();
  conta.estado.gatilhos.push({
    trigger_uuid: "g-manual",
    external_script_id: "tag-aamiagro",
    branch_includes: ["main"],
    branch_excludes: [],
    build_command: "",
    deploy_command: "npx wrangler deploy --minify",
    root_directory: "/",
  });
  const r = await rodar(["--aplicar", "--site", "aamiagro", "--gatilho", "todos"], { conta });
  assert.equal(r.codigo, 2);
  assert.match(r.texto, /DIFERENTE do sites.json. Não mexo/);
  assert.equal(conta.gatilhosDe("aamiagro").length, 2);
  assert.equal(conta.gatilhosDe("aamiagro")[0].deploy_command, "npx wrangler deploy --minify");
  assert.deepEqual(conta.gatilhosDe("aamiagro")[1].branch_excludes, ["main"]);
});

test("identificadores do GitHub em formato diferente do da conta: para antes de escrever", async () => {
  const conta = contaFalsa();
  conta.estado.gatilhos[0].repo_connection.provider_account_id = "achilles-media";
  conta.estado.gatilhos[0].repo_connection.repo_id = "veredascafe";
  const r = await rodar(["--aplicar", "--site", "aamiagro", "--gatilho", "previa"], { conta });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /não batem com os da conta/);
  assert.deepEqual(conta.escritas(), []);
});

test("sem gatilho de referência: só aplica com --pular-conferencia", async () => {
  const conta = contaFalsa({ referencia: false });
  const args = ["--aplicar", "--site", "aamiagro", "--gatilho", "previa"];
  const r = await rodar(args, { conta });
  assert.equal(r.codigo, 1);
  assert.match(r.texto, /--pular-conferencia/);
  assert.deepEqual(conta.escritas(), []);
  const r2 = await rodar([...args, "--pular-conferencia"], { conta });
  assert.equal(r2.codigo, 0);
  assert.equal(conta.gatilhosDe("aamiagro").length, 1);
});

test("token de build: usa o que existe; sem nenhum, só cria com id e segredo no ambiente", async () => {
  const args = ["--aplicar", "--site", "aamiagro", "--gatilho", "previa"];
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
  assert.equal(semToken.gatilhosDe("aamiagro")[0].build_token_uuid, "bt-1");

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
  assert.equal(dois.gatilhosDe("aamiagro")[0].build_token_uuid, "bt-b");
});
