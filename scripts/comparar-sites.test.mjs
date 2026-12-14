// Testes da ferramenta de comparação, com dois servidores HTTP locais.
//   node --test scripts/comparar-sites.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	chaveDe,
	classificar,
	comparar,
	executar,
	extrairLinks,
	formatarTexto,
	lerLista,
	mascararCredenciais,
	prepararBase,
} from "./comparar-sites.mjs";

const SCRIPT = fileURLToPath(new URL("./comparar-sites.mjs", import.meta.url));

const TIPOS = {
	html: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	png: "image/png",
	txt: "text/plain; charset=utf-8",
};

const PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

/** Um site pequeno e completo: páginas, estilo com imagem de fundo, script, imagens. */
function siteBase() {
	return {
		"/": `<!doctype html>
<html><head>
<link rel="stylesheet" href="/css/site.css?v=3">
<script src="js/app.js"></script>
</head><body>
<img src="/img/logo.png" srcset="/img/logo.png 1x, /img/logo@2x.png 2x" alt="">
<a href="/sobre/">Sobre</a>
<a href="contato.html#formulario">Contato</a>
<a href="https://wa.me/5534999999999">WhatsApp</a>
<a href="mailto:contato@exemplo.com">E-mail</a>
</body></html>
`,
		"/sobre/": `<!doctype html>
<html><body><h1>Sobre</h1><a href="../">Início</a><img src="equipe.png" alt=""></body></html>
`,
		"/sobre/equipe.png": PNG,
		"/contato.html":
			"<!doctype html>\n<html><body><h1>Contato</h1></body></html>\n",
		"/css/site.css":
			"body { margin: 0; }\n.topo { background: url('../img/fundo.png'); }\n",
		"/js/app.js": "console.log('oi');\n",
		"/img/logo.png": PNG,
		"/img/logo@2x.png": Buffer.concat([PNG, PNG]),
		"/img/fundo.png": Buffer.from([9, 8, 7]),
	};
}

const servidores = [];

/**
 * Sobe um servidor local que serve `arquivos` (caminho → corpo, ou objeto com
 * status, tipo, corpo, destino, atrasoMs). Uma chave com query ("/lista?p=2")
 * vale só para aquela query. `paginaDeErro` é o corpo do 404. Guarda quantas requisições chegou a atender ao
 * mesmo tempo, para conferir o limite de concorrência, e os cabeçalhos
 * Authorization recebidos.
 */
async function subirSite(
	arquivos,
	{ atrasoMs = 0, paginaDeErro = "<h1>Não encontrado</h1>" } = {},
) {
	const estado = {
		arquivos,
		simultaneas: 0,
		picoSimultaneas: 0,
		pedidos: [],
		autorizacoes: new Set(),
	};
	const servidor = createServer((pedido, resposta) => {
		const endereco = new URL(pedido.url, "http://local");
		const semQuery = decodeURIComponent(endereco.pathname);
		const comQuery = semQuery + endereco.search;
		const caminho =
			endereco.search !== "" && Object.hasOwn(estado.arquivos, comQuery)
				? comQuery
				: semQuery;
		estado.pedidos.push(semQuery);
		if (pedido.headers.authorization)
			estado.autorizacoes.add(pedido.headers.authorization);
		estado.simultaneas++;
		estado.picoSimultaneas = Math.max(
			estado.picoSimultaneas,
			estado.simultaneas,
		);
		resposta.on("close", () => {
			estado.simultaneas--;
		});
		const bruto = estado.arquivos[caminho];
		const item =
			bruto !== undefined &&
			(typeof bruto === "string" || Buffer.isBuffer(bruto))
				? { corpo: bruto }
				: bruto;
		const responder = () => {
			if (item === undefined) {
				resposta.writeHead(404, { "content-type": TIPOS.html });
				resposta.end(paginaDeErro);
				return;
			}
			if (item.nuncaResponde) return;
			if (item.destino) {
				resposta.writeHead(item.status ?? 301, { location: item.destino });
				resposta.end();
				return;
			}
			const extensao = semQuery.endsWith("/")
				? "html"
				: semQuery.split(".").pop();
			resposta.writeHead(item.status ?? 200, {
				"content-type":
					item.tipo ?? TIPOS[extensao] ?? "application/octet-stream",
			});
			resposta.end(item.corpo ?? "");
		};
		const espera = item?.atrasoMs ?? atrasoMs;
		if (espera > 0) setTimeout(responder, espera);
		else responder();
	});
	await new Promise((ok) => servidor.listen(0, "127.0.0.1", ok));
	servidores.push(servidor);
	estado.url = `http://127.0.0.1:${servidor.address().port}`;
	return estado;
}

after(async () => {
	for (const servidor of servidores) {
		servidor.closeAllConnections();
		await new Promise((ok) => servidor.close(ok));
	}
});

const caminhos = (itens) => itens.map((item) => item.caminho);
const RAPIDO = { esperaEntreTentativasMs: 1 };

/** Roda a linha de comando dentro do próprio processo de teste. */
async function rodar(argumentos) {
	const texto = { saida: "", erros: "" };
	const codigo = await executar(argumentos, {
		saida: { write: (t) => (texto.saida += t) },
		erros: { write: (t) => (texto.erros += t) },
	});
	return { codigo, ...texto };
}

function rodarCli(argumentos) {
	return new Promise((ok, falhar) => {
		const processo = spawn(process.execPath, [SCRIPT, ...argumentos], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let saida = "";
		let erros = "";
		processo.stdout.on("data", (d) => {
			saida += d;
		});
		processo.stderr.on("data", (d) => {
			erros += d;
		});
		processo.on("error", falhar);
		processo.on("close", (codigo) => ok({ codigo, saida, erros }));
	});
}

describe("pronto quando", () => {
	test("dois endereços iguais dão tudo igual e saída zero", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());

		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.resultado, "igual");
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.deepEqual(caminhos(relatorio.iguais), [
			"/",
			"/contato.html",
			"/css/site.css?v=3",
			"/img/fundo.png",
			"/img/logo%402x.png",
			"/img/logo.png",
			"/js/app.js",
			"/sobre/",
			"/sobre/equipe.png",
		]);
		for (const grupo of [
			"diferentes",
			"faltamNaPrevia",
			"faltamNoAtual",
			"erros",
			"ausentesNosDois",
		]) {
			assert.deepEqual(relatorio[grupo], [], grupo);
		}
		assert.deepEqual(relatorio.avisos, []);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 0, cli.saida + cli.erros);
		assert.match(cli.saida, /Resultado: TUDO IGUAL — 9 iguais, 0 diferentes/);
		assert.match(cli.saida, /IGUAIS \(9\)/);
	});

	test("com um arquivo alterado, aponta o arquivo e sai com erro", async () => {
		const alterado = siteBase();
		alterado["/css/site.css"] =
			"body { margin: 0; }\n.topo { background: red; }\n";
		const previa = await subirSite(alterado);
		const atual = await subirSite({
			...siteBase(),
			"/img/fundo.png": undefined,
		});
		// A prévia deixou de citar o fundo.png; ele também não existe no atual deste teste.
		delete atual.arquivos["/img/fundo.png"];
		atual.arquivos["/css/site.css"] =
			"body { margin: 0; }\n.topo { background: blue; }\n";

		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.resultado, "diferente");
		assert.equal(relatorio.codigoDeSaida, 1);
		assert.deepEqual(caminhos(relatorio.diferentes), ["/css/site.css?v=3"]);
		const [item] = relatorio.diferentes;
		assert.match(item.motivos[0], /conteúdo diferente/);
		assert.deepEqual(item.primeiraDiferenca, {
			linha: 2,
			coluna: 21,
			previa: ".topo { background: red; }",
			atual: ".topo { background: blue; }",
		});
		assert.notEqual(item.previa.sha256, item.atual.sha256);
		assert.equal(relatorio.iguais.length, 7);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 1, cli.saida + cli.erros);
		assert.match(cli.saida, /DIFERENTES \(1\)\n {2}\/css\/site\.css\?v=3\n/);
		assert.match(cli.saida, /primeira diferença na linha 2/);
		assert.match(cli.saida, /Resultado: HÁ DIFERENÇA/);
	});

	test("arquivo binário alterado também é apontado", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/img/logo.png": Buffer.concat([PNG, Buffer.from([0])]),
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.diferentes), ["/img/logo.png"]);
		assert.equal(relatorio.diferentes[0].primeiraDiferenca, undefined);
		assert.equal(relatorio.codigoDeSaida, 1);
	});

	test("com um arquivo faltando na prévia, aponta o que falta", async () => {
		const semLogo = siteBase();
		delete semLogo["/img/logo@2x.png"];
		const previa = await subirSite(semLogo);
		const atual = await subirSite(siteBase());

		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 1);
		assert.deepEqual(caminhos(relatorio.faltamNaPrevia), [
			"/img/logo%402x.png",
		]);
		assert.deepEqual(relatorio.faltamNoAtual, []);
		assert.deepEqual(relatorio.diferentes, []);
		assert.equal(relatorio.faltamNaPrevia[0].previa.status, 404);
		assert.equal(relatorio.faltamNaPrevia[0].atual.status, 200);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 1);
		assert.match(
			cli.saida,
			/FALTAM NA PRÉVIA \(1\) — existem no site atual e não na prévia\n {2}\/img\/logo%402x\.png {2}\(prévia 404, atual 200\)/,
		);
	});

	test("página que só existe no site atual é achada pelo rastreio do site atual", async () => {
		// O caso da seção 5 do plano: o site atual ganhou uma página depois da cópia.
		const previa = await subirSite(siteBase());
		const novo = siteBase();
		novo["/"] = novo["/"].replace(
			"</body>",
			'<a href="/promocao.html">Promoção</a></body>',
		);
		novo["/promocao.html"] = '<!doctype html><img src="/img/promo.png">';
		novo["/img/promo.png"] = PNG;
		const atual = await subirSite(novo);

		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.faltamNaPrevia), [
			"/img/promo.png",
			"/promocao.html",
		]);
		assert.deepEqual(caminhos(relatorio.diferentes), ["/"]);
		assert.equal(relatorio.codigoDeSaida, 1);
	});

	test("arquivo que falta no site atual aparece no outro grupo", async () => {
		const semContato = siteBase();
		delete semContato["/contato.html"];
		const previa = await subirSite(siteBase());
		const atual = await subirSite(semContato);
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.faltamNoAtual), ["/contato.html"]);
		assert.deepEqual(relatorio.faltamNaPrevia, []);
		assert.equal(relatorio.codigoDeSaida, 1);
	});
});

describe("lista do CI", () => {
	test("arquivo que está só na lista (sem link) é conferido", async () => {
		const comSolto = () => ({
			...siteBase(),
			"/downloads/tabela.txt": "preços\n",
		});
		const previa = await subirSite(comSolto());
		const atual = await subirSite(comSolto());
		atual.arquivos["/downloads/tabela.txt"] = "preços novos\n";

		const semLista = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(
			semLista.codigoDeSaida,
			0,
			"sem a lista o arquivo solto não é achado",
		);

		const lista = lerLista("index.html\ndownloads/tabela.txt\n");
		const comLista = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(comLista.diferentes), ["/downloads/tabela.txt"]);
		assert.equal(comLista.diferentes[0].origem, "lista");
		// index.html não existe como endereço nesses servidores de teste, nos dois lados.
		assert.deepEqual(caminhos(comLista.ausentesNosDois), ["/index.html"]);
		assert.equal(comLista.codigoDeSaida, 1);
	});

	test("--sem-rastreio confere só a lista e a página inicial", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista: ["/js/app.js"],
			rastrear: false,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.iguais), ["/", "/js/app.js"]);
	});

	test("pela linha de comando, com --lista, --json e --salvar-json", async () => {
		const pasta = await mkdtemp(join(tmpdir(), "comparar-sites-"));
		try {
			const previa = await subirSite({ ...siteBase(), "/solto.txt": "a\n" });
			const atual = await subirSite({ ...siteBase(), "/solto.txt": "b\n" });
			const arquivoLista = join(pasta, "publicados.json");
			const arquivoJson = join(pasta, "resultado.json");
			await writeFile(
				arquivoLista,
				JSON.stringify({ arquivos: ["solto.txt"] }),
			);

			const cli = await rodarCli([
				previa.url,
				atual.url,
				"--lista",
				arquivoLista,
				"--json",
				"--salvar-json",
				arquivoJson,
			]);
			assert.equal(cli.codigo, 1, cli.erros);
			const impresso = JSON.parse(cli.saida);
			assert.deepEqual(caminhos(impresso.diferentes), ["/solto.txt"]);
			assert.equal(impresso.resumo.diferentes, 1);
			assert.equal(impresso.resumo.iguais, 9);
			assert.deepEqual(
				JSON.parse(await readFile(arquivoJson, "utf8")),
				impresso,
			);
		} finally {
			await rm(pasta, { recursive: true, force: true });
		}
	});

	test("lerLista aceita texto e JSON", () => {
		const esperado = ["/index.html", "/img/a%20b.png", "/css/site.css"];
		assert.deepEqual(
			lerLista(
				"# publicados\nindex.html\n\n./img/a b.png\r\n/css/site.css\nindex.html\n",
			),
			esperado,
		);
		assert.deepEqual(
			lerLista('["index.html", "img/a b.png", "css\\\\site.css"]'),
			esperado,
		);
		assert.deepEqual(
			lerLista(
				'{"arquivos":[{"caminho":"index.html"},{"path":"img/a b.png"},{"arquivo":"css/site.css"}]}',
			),
			esperado,
		);
		assert.throws(() => lerLista('{"outra":1}'), /arquivos/);
		assert.throws(() => lerLista("[1]"), /sem caminho/);
	});
});

describe("resposta", () => {
	test("redirecionamento interno com o mesmo conteúdo é igual, com observação", async () => {
		// Workers manda /contato.html para /contato; o Netlify responde direto.
		const comRedirecionamento = siteBase();
		comRedirecionamento["/contato"] = {
			corpo: comRedirecionamento["/contato.html"],
			tipo: TIPOS.html,
		};
		comRedirecionamento["/contato.html"] = { status: 307, destino: "/contato" };
		const previa = await subirSite(comRedirecionamento);
		const atual = await subirSite(siteBase());

		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		const item = relatorio.iguais.find((i) => i.caminho === "/contato.html");
		assert.deepEqual(item.previa.redirecionamentos, ["/contato"]);
		assert.match(
			item.observacoes[0],
			/redirecionamento diferente \(prévia vai para \/contato, atual responde direto\)/,
		);

		const estrito = await comparar({
			previa: previa.url,
			atual: atual.url,
			estrito: true,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(estrito.diferentes), ["/contato.html"]);
		assert.equal(estrito.codigoDeSaida, 1);
	});

	test("redirecionamento para fora do site compara o destino, sem sair do site", async () => {
		const fora = await subirSite({ "/": "não devia ser buscado" });
		const montar = (destino) => {
			const site = siteBase();
			site["/"] = site["/"].replace("</body>", '<a href="/zap">Zap</a></body>');
			site["/zap"] = { status: 302, destino };
			return site;
		};
		const previa = await subirSite(montar(`${fora.url}/a`));
		const igual = await subirSite(montar(`${fora.url}/a`));
		const outro = await subirSite(montar(`${fora.url}/b`));

		const mesmo = await comparar({
			previa: previa.url,
			atual: igual.url,
			...RAPIDO,
		});
		assert.equal(mesmo.codigoDeSaida, 0);
		assert.equal(
			mesmo.iguais.find((i) => i.caminho === "/zap").previa.destinoExterno,
			`${fora.url}/a`,
		);

		const diferente = await comparar({
			previa: previa.url,
			atual: outro.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(diferente.diferentes), ["/zap"]);
		assert.match(
			diferente.diferentes[0].motivos[0],
			/redireciona para lugares diferentes/,
		);
		assert.deepEqual(fora.pedidos, []);
	});

	test("resposta diferente que não é falta conta como diferença", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/js/app.js": { status: 403, corpo: "proibido" },
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.diferentes), ["/js/app.js"]);
		assert.match(relatorio.diferentes[0].motivos[0], /prévia 403, atual 200/);
	});

	test("tipo de conteúdo diferente é observação; no modo estrito é diferença", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/js/app.js": {
				corpo: "console.log('oi');\n",
				tipo: "application/javascript",
			},
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.match(
			relatorio.iguais.find((i) => i.caminho === "/js/app.js").observacoes[0],
			/tipo de conteúdo diferente/,
		);
		const estrito = await comparar({
			previa: previa.url,
			atual: atual.url,
			estrito: true,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(estrito.diferentes), ["/js/app.js"]);
	});

	test("link quebrado nos dois lados não é diferença, mas aparece", async () => {
		const quebrado = () => {
			const site = siteBase();
			site["/"] = site["/"].replace(
				"</body>",
				'<img src="/img/sumiu.png"></body>',
			);
			return site;
		};
		const previa = await subirSite(quebrado());
		const atual = await subirSite(quebrado());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.deepEqual(caminhos(relatorio.ausentesNosDois), ["/img/sumiu.png"]);
		assert.match(formatarTexto(relatorio), /AUSENTES NOS DOIS \(1\)/);
	});

	test("site que responde 200 para endereço inexistente gera aviso", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/__comparar-sites-endereco-que-nao-existe": "<h1>início</h1>",
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.equal(relatorio.avisos.length, 2);
		assert.match(
			relatorio.avisos[0],
			/A prévia responde 200 para um endereço que não existe/,
		);
		assert.match(relatorio.avisos[1], /prévia 200, atual 404/);
		assert.equal(relatorio.enderecoInexistente.atual.status, 404);
	});
	test("num site que responde 200 para tudo, o arquivo que falta ganha uma pista", async () => {
		const inicio = siteBase()["/"];
		const semScript = siteBase();
		delete semScript["/js/app.js"];
		const previa = await subirSite(semScript);
		// Imita o "tudo cai na página inicial": o que não existe devolve o início.
		previa.arquivos = new Proxy(semScript, {
			get: (alvo, chave) => alvo[chave] ?? inicio,
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.diferentes), ["/js/app.js"]);
		assert.match(
			relatorio.diferentes[0].observacoes.at(-1),
			/provavelmente o arquivo falta na prévia/,
		);
		assert.match(formatarTexto(relatorio), /obs\.: a prévia devolveu aqui/);
	});
});

describe("limites", () => {
	test("respeita o limite de concorrência em cada site", async () => {
		const grande = () => {
			const site = { "/": "" };
			for (let i = 0; i < 30; i++) {
				site[`/p${i}.html`] = `<p>${i}</p>`;
				site["/"] += `<a href="/p${i}.html">${i}</a>`;
			}
			return site;
		};
		const previa = await subirSite(grande(), { atrasoMs: 15 });
		const atual = await subirSite(grande(), { atrasoMs: 15 });
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			concorrencia: 3,
			...RAPIDO,
		});
		assert.equal(relatorio.resumo.iguais, 31);
		assert.equal(previa.picoSimultaneas, 3);
		assert.equal(atual.picoSimultaneas, 3);
	});

	test("tempo esgotado vira conferência incompleta, com saída 2", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/js/app.js": { nuncaResponde: true },
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			tempoLimiteMs: 150,
			tentativas: 2,
			...RAPIDO,
		});
		assert.equal(relatorio.resultado, "incompleto");
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.deepEqual(caminhos(relatorio.erros), ["/js/app.js"]);
		assert.deepEqual(relatorio.erros[0].motivos, [
			"prévia: tempo esgotado (0.15 s)",
		]);
		assert.equal(
			previa.pedidos.filter((p) => p === "/js/app.js").length,
			2,
			"tenta de novo uma vez",
		);
		assert.match(
			formatarTexto(relatorio),
			/NÃO DEU PARA CONFERIR \(1\)[\s\S]*Resultado: CONFERÊNCIA INCOMPLETA/,
		);
	});

	test("endereço fora do ar vira erro, sem travar", async () => {
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: "http://127.0.0.1:9",
			atual: atual.url,
			tentativas: 1,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.ok(caminhos(relatorio.erros).includes("/"));
		assert.match(relatorio.erros[0].motivos[0], /^prévia: /);
	});

	test("falha passageira (503) é tentada de novo", async () => {
		let chamadas = 0;
		const previa = await subirSite(siteBase());
		const original = previa.arquivos["/js/app.js"];
		Object.defineProperty(previa.arquivos, "/js/app.js", {
			get: () =>
				chamadas++ === 0 ? { status: 503, corpo: "ocupado" } : original,
		});
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.equal(chamadas, 2);
	});

	test("teto de arquivos: avisa e marca como incompleto", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			maxArquivos: 4,
			...RAPIDO,
		});
		assert.equal(relatorio.resumo.total, 4);
		assert.ok(relatorio.resumo.naoConferidos >= 1);
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.match(relatorio.avisos.at(-1), /teto de 4 arquivos/);
	});

	test("laço de redirecionamento não trava", async () => {
		const laco = () => ({
			"/": '<a href="/a">a</a>',
			"/a": { destino: "/b" },
			"/b": { destino: "/a" },
		});
		const previa = await subirSite(laco());
		const atual = await subirSite(laco());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.erros), ["/a"]);
		assert.match(relatorio.erros[0].motivos[0], /redirecionamentos demais/);
	});
});

describe("linha de comando", () => {
	const capturar = () => {
		const texto = { saida: "", erros: "" };
		return {
			texto,
			fluxos: {
				saida: { write: (t) => (texto.saida += t) },
				erros: { write: (t) => (texto.erros += t) },
			},
		};
	};

	test("uso errado sai com 2 e mostra a ajuda", async () => {
		for (const argumentos of [
			[],
			["https://a.exemplo"],
			["a", "b"],
			["https://a.exemplo", "ftp://b.exemplo"],
			["https://a.exemplo", "https://b.exemplo", "--nao-existe"],
			["https://a.exemplo", "https://b.exemplo", "--concorrencia", "zero"],
			["https://a.exemplo", "https://b.exemplo", "--lista", "/nao/existe.txt"],
		]) {
			const { texto, fluxos } = capturar();
			assert.equal(await executar(argumentos, fluxos), 2, argumentos.join(" "));
			assert.match(texto.erros, /^Erro: /);
			assert.match(texto.erros, /Uso: node scripts\/comparar-sites\.mjs/);
			assert.equal(texto.saida, "");
		}
	});

	test("--ajuda sai com 0", async () => {
		const { texto, fluxos } = capturar();
		assert.equal(await executar(["--ajuda"], fluxos), 0);
		assert.match(texto.saida, /^Uso: /);
	});

	test("roda também pela entrada padrão (curl ... | node)", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const codigo = await readFile(SCRIPT);
		const resultado = await new Promise((ok, falhar) => {
			const processo = spawn(
				process.execPath,
				["--input-type=module", "-", previa.url, atual.url],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			let saida = "";
			processo.stdout.on("data", (d) => {
				saida += d;
			});
			processo.on("error", falhar);
			processo.on("close", (c) => ok({ codigo: c, saida }));
			processo.stdin.end(codigo);
		});
		assert.equal(resultado.codigo, 0);
		assert.match(resultado.saida, /Resultado: TUDO IGUAL/);
	});
});

describe("peças", () => {
	test("extrairLinks pega os endereços citados no HTML", () => {
		const html = `<base href="/site/">
      <a href="pagina.html#topo">x</a> <a href='/abs.html?x=1&amp;y=2'>y</a> <a href=solto.html>z</a>
      <img src="img/a.png" srcset="img/a.png 1x, img/a@2x.png 2x" data-src="img/preguica.png">
      <video poster="capa.jpg"><source src="filme.mp4"></video>
      <link rel="preload" imagesrcset="img/b.webp 800w">
      <div style="background:url(img/fundo.png)"></div>
      <a href="#ancora">a</a> <a href="mailto:a@b.c">m</a> <a href="tel:+5534">t</a>
      <a href="javascript:void(0)">j</a> <img src="data:image/png;base64,AAAA">
      <a href="https://outro.exemplo/fora">fora</a> <a href="http://[">quebrado</a>`;
		assert.deepEqual(
			extrairLinks(
				html,
				"html",
				new URL("https://exemplo.com/dir/index.html"),
			).sort(),
			[
				"https://exemplo.com/abs.html?x=1&y=2",
				"https://exemplo.com/site/",
				"https://exemplo.com/site/capa.jpg",
				"https://exemplo.com/site/filme.mp4",
				"https://exemplo.com/site/img/a.png",
				"https://exemplo.com/site/img/a@2x.png",
				"https://exemplo.com/site/img/b.webp",
				"https://exemplo.com/site/img/fundo.png",
				"https://exemplo.com/site/img/preguica.png",
				"https://exemplo.com/site/pagina.html",
				"https://exemplo.com/site/solto.html",
				"https://outro.exemplo/fora",
			],
		);
	});

	test("extrairLinks pega url() e @import no CSS, relativos ao próprio CSS", () => {
		const css = `@import "base.css"; @import url(tema.css);
      @font-face { src: url("../fontes/a.woff2") format("woff2"), url(  '../fontes/a.woff'  ); }
      .x { background: url(data:image/gif;base64,AAAA); }`;
		assert.deepEqual(
			extrairLinks(
				css,
				"css",
				new URL("https://exemplo.com/css/site.css"),
			).sort(),
			[
				"https://exemplo.com/css/base.css",
				"https://exemplo.com/css/tema.css",
				"https://exemplo.com/fontes/a.woff",
				"https://exemplo.com/fontes/a.woff2",
			],
		);
	});

	test("chaveDe trata as duas origens como o mesmo site e ignora o resto", () => {
		const bases = [
			prepararBase("https://previa.exemplo.dev", "a"),
			prepararBase("https://atual.exemplo.com/loja", "b"),
		];
		assert.equal(
			chaveDe(new URL("https://previa.exemplo.dev/a/b.png?v=1#topo"), bases),
			"/a/b.png?v=1",
		);
		assert.equal(
			chaveDe(new URL("https://atual.exemplo.com/loja?p=2"), bases),
			"/?p=2",
		);
		assert.equal(
			chaveDe(new URL("https://atual.exemplo.com/loja/a b.png"), bases),
			"/a%20b.png",
		);
		assert.equal(
			chaveDe(new URL("https://atual.exemplo.com/loja"), bases),
			"/",
		);
		assert.equal(
			chaveDe(new URL("https://atual.exemplo.com/outra/x"), bases),
			null,
		);
		assert.equal(chaveDe(new URL("https://fora.exemplo/x"), bases), null);
	});

	test("link absoluto para o outro endereço é tratado como interno", async () => {
		const atual = await subirSite(siteBase());
		const apontando = siteBase();
		apontando["/"] = apontando["/"].replace(
			'href="/sobre/"',
			`href="${atual.url}/sobre/"`,
		);
		apontando["/extra.html"] = "<p>extra</p>";
		atual.arquivos["/extra.html"] = "<p>extra</p>";
		apontando["/"] = apontando["/"].replace(
			"</body>",
			`<a href="${atual.url}/extra.html">e</a></body>`,
		);
		const previa = await subirSite(apontando);
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.ok(caminhos(relatorio.iguais).includes("/extra.html"));
		assert.deepEqual(caminhos(relatorio.diferentes), ["/"]);
	});

	test("site publicado numa subpasta", async () => {
		const naSubpasta = (prefixo) =>
			Object.fromEntries(
				Object.entries({
					"/": '<a href="b.html">b</a><img src="i.png">',
					"/b.html": "<p>b</p>",
					"/i.png": PNG,
				}).map(([c, v]) => [prefixo + c, v]),
			);
		const previa = await subirSite(naSubpasta("/v2"));
		const atual = await subirSite(naSubpasta(""));
		const relatorio = await comparar({
			previa: `${previa.url}/v2`,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.deepEqual(caminhos(relatorio.iguais), ["/", "/b.html", "/i.png"]);
	});

	test("classificar: os dois com o mesmo erro do servidor não contam como iguais", () => {
		const lado = {
			status: 500,
			redirecionamentos: [],
			sha256: "x",
			bytes: 1,
			tipo: "text/html",
		};
		assert.equal(classificar(lado, lado).situacao, "erro");
	});
});

// ----------------------------------------------------------------------------
// Revisão do PR, rodada 1: cada teste abaixo falhava antes da correção.

describe("nada para comparar não é tudo igual", () => {
	test("página inicial 404 nos dois lados dá conferência incompleta, saída 2", async () => {
		const previa = await subirSite({});
		const atual = await subirSite({});
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.resultado, "incompleto");
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.deepEqual(caminhos(relatorio.ausentesNosDois), ["/"]);
		assert.match(
			relatorio.avisos.join("\n"),
			/a página inicial não existe em nenhum dos dois endereços \(prévia 404, atual 404\)/,
		);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 2, cli.saida + cli.erros);
		assert.match(cli.saida, /Resultado: CONFERÊNCIA INCOMPLETA/);
		assert.doesNotMatch(cli.saida, /TUDO IGUAL/);
	});

	test("lista inteira ausente nos dois lados dá conferência incompleta, saída 2", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista: lerLista("de-outro-site/a.txt\nde-outro-site/b.txt\n"),
			...RAPIDO,
		});
		assert.equal(relatorio.resultado, "incompleto");
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.equal(relatorio.resumo.ausentesNosDois, 2);
		assert.match(
			relatorio.avisos.join("\n"),
			/nenhum dos 2 arquivos da lista existe em nenhum dos dois endereços/,
		);
		assert.match(formatarTexto(relatorio), /CONFERÊNCIA INCOMPLETA/);
	});

	test("lista com parte ausente nos dois continua valendo", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista: lerLista("_headers\njs/app.js\n"),
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.deepEqual(relatorio.avisos, []);
	});
});

describe("erro do servidor num lado só", () => {
	for (const status of [503, 429, 500, 502]) {
		test(`${status} que persiste na prévia dá conferência incompleta, saída 2`, async () => {
			const previa = await subirSite({
				...siteBase(),
				"/js/app.js": { status, corpo: "fora do ar" },
			});
			const atual = await subirSite(siteBase());
			const relatorio = await comparar({
				previa: previa.url,
				atual: atual.url,
				...RAPIDO,
			});
			assert.deepEqual(caminhos(relatorio.erros), ["/js/app.js"]);
			assert.deepEqual(relatorio.diferentes, []);
			assert.equal(relatorio.resultado, "incompleto");
			assert.equal(relatorio.codigoDeSaida, 2);
			assert.match(
				relatorio.erros[0].motivos[0],
				new RegExp(`^prévia: respondeu ${status} `),
			);
			assert.equal(
				previa.pedidos.filter((p) => p === "/js/app.js").length,
				2,
				"tenta de novo uma vez antes de desistir",
			);
		});
	}

	test("erro do servidor no site atual, com o arquivo ausente na prévia, também é incompleto", async () => {
		const semScript = siteBase();
		delete semScript["/js/app.js"];
		const previa = await subirSite(semScript);
		const atual = await subirSite({
			...siteBase(),
			"/js/app.js": { status: 503, corpo: "fora do ar" },
		});
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.erros), ["/js/app.js"]);
		assert.deepEqual(relatorio.erros[0].motivos, [
			"atual: respondeu 503 (erro do servidor)",
		]);
		assert.equal(relatorio.codigoDeSaida, 2);
	});

	test("classificar: 403 contra 200 continua sendo diferença", () => {
		const lado = (status) => ({
			status,
			redirecionamentos: [],
			sha256: "x",
			bytes: 1,
			tipo: "text/html",
		});
		assert.equal(classificar(lado(403), lado(200)).situacao, "difere");
		assert.equal(classificar(lado(200), lado(503)).situacao, "erro");
		assert.equal(classificar(lado(404), lado(429)).situacao, "erro");
	});
});

describe("página de texto grande demais para rastrear", () => {
	const comPaginaGrande = () => {
		const site = siteBase();
		site["/"] = site["/"].replace(
			"</body>",
			'<a href="/grande.html">Grande</a></body>',
		);
		// Pouco mais de 2 MB, com um link que só ela tem, lá no fim.
		site["/grande.html"] =
			`<!doctype html>\n${"<p>linha de enchimento</p>\n".repeat(81_000)}<a href="/so-a-grande-cita.html">x</a>\n`;
		site["/so-a-grande-cita.html"] = "<p>só a grande cita</p>";
		return site;
	};

	test("gera aviso e deixa a conferência incompleta, saída 2", async () => {
		const previa = await subirSite(comPaginaGrande());
		const atual = await subirSite(comPaginaGrande());
		assert.ok(previa.arquivos["/grande.html"].length > 2 * 1024 * 1024);
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.ok(caminhos(relatorio.iguais).includes("/grande.html"));
		assert.ok(!caminhos(relatorio.iguais).includes("/so-a-grande-cita.html"));
		assert.equal(relatorio.resultado, "incompleto");
		assert.equal(relatorio.codigoDeSaida, 2);
		assert.equal(relatorio.resumo.naoRastreados, 1);
		assert.match(
			relatorio.avisos.join("\n"),
			/\/grande\.html tem mais de 2 MB e os links de dentro não foram seguidos/,
		);
		const texto = formatarTexto(relatorio);
		assert.match(texto, /AVISOS[\s\S]*\/grande\.html tem mais de 2 MB/);
		assert.match(texto, /Resultado: CONFERÊNCIA INCOMPLETA/);
	});

	test("sem rastreio não há o que avisar", async () => {
		const previa = await subirSite(comPaginaGrande());
		const atual = await subirSite(comPaginaGrande());
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista: ["/grande.html"],
			rastrear: false,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.deepEqual(relatorio.avisos, []);
	});
});

describe("query string", () => {
	test("/lista?p=2 com conteúdo diferente nos dois lados é apontada", async () => {
		const montar = (pagina2) => ({
			"/": '<a href="/lista?p=1">1</a> <a href="/lista?p=2">2</a> <a href="/lista">0</a>',
			"/lista": { corpo: "<p>página 0</p>", tipo: TIPOS.html },
			"/lista?p=1": { corpo: "<p>página 1</p>", tipo: TIPOS.html },
			"/lista?p=2": { corpo: pagina2, tipo: TIPOS.html },
		});
		const previa = await subirSite(montar("<p>página 2</p>"));
		const atual = await subirSite(montar("<p>página 2, mudada</p>"));
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.deepEqual(caminhos(relatorio.diferentes), ["/lista?p=2"]);
		assert.deepEqual(caminhos(relatorio.iguais), ["/", "/lista", "/lista?p=1"]);
		assert.equal(relatorio.codigoDeSaida, 1);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 1, cli.saida + cli.erros);
		assert.match(cli.saida, /DIFERENTES \(1\)\n {2}\/lista\?p=2\n/);
	});
});

describe("texto que faria a leitura dos links travar", () => {
	const TAMANHO = 1_900_000; // logo abaixo dos 2 MB a partir dos quais o texto nem é lido
	const encher = (pedaco) => pedaco.repeat(Math.ceil(TAMANHO / pedaco.length));
	const casos = {
		"url( repetido": ["css", encher("url(")],
		'url(" repetido': ["css", encher('url("')],
		"url( com espaço repetido": ["css", encher("url( ")],
		"url(a repetido": ["css", encher("url(a")],
		"url( seguido de 1,9 MB de espaços": ["css", `url(${" ".repeat(TAMANHO)}`],
		'@import " repetido': ["css", encher('@import "')],
		"@import seguido de espaços, repetido": ["css", encher("@import    ")],
		"<base repetido, sem fechar": ["html", encher("<base ")],
		"<base repetido e fechado, sem href": ["html", encher("<base x>")],
		"href= repetido": ["html", encher(" href=")],
		'href=" repetido': ["html", encher(' href="')],
		"src com espaços, repetido": ["html", encher(" src   ")],
	};
	for (const [nome, [tipo, texto]] of Object.entries(casos)) {
		test(`extrairLinks lê ${nome} em menos de 2 s`, () => {
			const comeco = performance.now();
			extrairLinks(texto, tipo, new URL("https://exemplo.com/css/site.css"));
			const gasto = performance.now() - comeco;
			assert.ok(gasto < 2000, `levou ${Math.round(gasto)} ms`);
		});
	}

	test("a leitura de uma vez só acha os mesmos endereços", () => {
		const em = (texto, tipo = "css") =>
			extrairLinks(texto, tipo, new URL("https://exemplo.com/css/site.css"))
				.map((u) => u.replace("https://exemplo.com", ""))
				.sort();
		assert.deepEqual(
			em(
				`a{b:url(um.png)}c{d:URL( "dois.png" )}e{f:url('tr(e)s.png')}
				 g{h:url(quatro.png}i{j:url("cinco.png" x)}k{l:url("seis.png`,
			),
			["/css/dois.png", "/css/tr(e)s.png", "/css/um.png"],
		);
		assert.deepEqual(em(`@import 'a.css';@IMPORT\n"b.css";@import "c.css`), [
			"/css/a.css",
			"/css/b.css",
		]);
		assert.deepEqual(
			em(
				'<base target="_blank"><base href="/x/"><a href="y.html">y</a>',
				"html",
			),
			["/x/", "/x/y.html"],
		);
		assert.deepEqual(
			em('<basefont href="/x/"><a href="y.html">y</a>', "html"),
			// <basefont> não é <base>: o href dele é só mais um endereço citado.
			["/css/y.html", "/x/"],
		);
	});

	test("CSS grande só com url( é conferido dentro do tempo limite", async () => {
		const montar = () => {
			const site = siteBase();
			site["/css/site.css"] =
				`${encher("url(")}\n.topo{background:url(../img/fundo.png)}\n`;
			return site;
		};
		const previa = await subirSite(montar());
		const atual = await subirSite(montar());
		const comeco = performance.now();
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			tempoLimiteMs: 5000,
			...RAPIDO,
		});
		const gasto = performance.now() - comeco;
		assert.ok(gasto < 5000, `levou ${Math.round(gasto)} ms`);
		assert.equal(relatorio.codigoDeSaida, 0);
		assert.ok(caminhos(relatorio.iguais).includes("/img/fundo.png"));
	});
});

describe("opções da linha de comando", () => {
	const comRedirecionamento = () => {
		const site = siteBase();
		site["/contato"] = { corpo: site["/contato.html"], tipo: TIPOS.html };
		site["/contato.html"] = { status: 307, destino: "/contato" };
		return site;
	};

	test("--estrito faz o redirecionamento diferente contar", async () => {
		const previa = await subirSite(comRedirecionamento());
		const atual = await subirSite(siteBase());
		const solto = await rodar([previa.url, atual.url, "--json"]);
		assert.equal(solto.codigo, 0, solto.erros);
		assert.equal(JSON.parse(solto.saida).resumo.diferentes, 0);

		const estrito = await rodar([previa.url, atual.url, "--json", "--estrito"]);
		assert.equal(estrito.codigo, 1, estrito.erros);
		assert.deepEqual(caminhos(JSON.parse(estrito.saida).diferentes), [
			"/contato.html",
		]);
	});

	test("--sem-rastreio não segue os links", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const rastreando = await rodar([previa.url, atual.url, "--json"]);
		assert.equal(JSON.parse(rastreando.saida).resumo.total, 9);

		const sem = await rodar([
			previa.url,
			atual.url,
			"--json",
			"--sem-rastreio",
		]);
		assert.equal(sem.codigo, 0, sem.erros);
		assert.deepEqual(caminhos(JSON.parse(sem.saida).iguais), ["/"]);
		assert.deepEqual(
			new Set(previa.pedidos.slice(-2)),
			new Set(["/", "/__comparar-sites-endereco-que-nao-existe"]),
		);
	});

	test("--tempo-limite é em segundos: resposta de 400 ms cabe em 2", async () => {
		const lento = () => ({
			...siteBase(),
			"/js/app.js": { corpo: "console.log('oi');\n", atrasoMs: 400 },
		});
		const previa = await subirSite(lento());
		const atual = await subirSite(lento());
		const cli = await rodar([previa.url, atual.url, "--tempo-limite", "2"]);
		assert.equal(cli.codigo, 0, cli.saida + cli.erros);
		assert.match(cli.saida, /Resultado: TUDO IGUAL/);
	});

	test("--tempo-limite corta a requisição que passa do tempo, e aceita fração", async () => {
		const previa = await subirSite({
			...siteBase(),
			"/js/app.js": { nuncaResponde: true },
		});
		const atual = await subirSite(siteBase());
		const comeco = performance.now();
		const cli = await rodar([previa.url, atual.url, "--tempo-limite", "0.3"]);
		const gasto = performance.now() - comeco;
		assert.equal(cli.codigo, 2, cli.saida + cli.erros);
		assert.match(cli.saida, /prévia: tempo esgotado \(0\.3 s\)/);
		assert.match(cli.saida, /Resultado: CONFERÊNCIA INCOMPLETA/);
		assert.ok(
			gasto >= 600,
			`duas tentativas de 0,3 s; levou ${Math.round(gasto)} ms`,
		);
		assert.ok(gasto < 10_000, `levou ${Math.round(gasto)} ms`);
	});

	test("--tempo-limite muito pequeno vira 1 ms; zero e texto dão mensagem clara", async () => {
		const previa = await subirSite({ "/": { nuncaResponde: true } });
		const atual = await subirSite({ "/": "<p>oi</p>" });
		const minimo = await rodar([
			previa.url,
			atual.url,
			"--tempo-limite",
			"0.0001",
		]);
		assert.equal(minimo.codigo, 2);
		assert.match(minimo.saida, /tempo esgotado \(0\.001 s\)/);

		for (const valor of ["0", "-1", "dez"]) {
			const cli = await rodar([
				previa.url,
				atual.url,
				`--tempo-limite=${valor}`,
			]);
			assert.equal(cli.codigo, 2);
			assert.ok(
				cli.erros.startsWith(
					`Erro: Valor inválido para --tempo-limite: "${valor}".`,
				),
				cli.erros,
			);
		}
		// Chamando a função direto, o tempo limite também pode ser fracionário.
		const direto = await comparar({
			previa: atual.url,
			atual: atual.url,
			tempoLimiteMs: 1500.5,
		});
		assert.equal(direto.codigoDeSaida, 0);
	});

	test("--max-arquivos limita e deixa incompleto", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const cli = await rodar([
			previa.url,
			atual.url,
			"--json",
			"--max-arquivos",
			"4",
		]);
		assert.equal(cli.codigo, 2, cli.erros);
		const relatorio = JSON.parse(cli.saida);
		assert.equal(relatorio.resumo.total, 4);
		// Dos 9 arquivos, 4 entram; os links de 4 dos outros foram vistos nas
		// páginas lidas (o nono só é citado numa página que ficou de fora).
		assert.equal(relatorio.resumo.naoConferidos, 4);
		assert.match(relatorio.avisos.at(-1), /teto de 4 arquivos/);

		const fracionado = await rodar([
			previa.url,
			atual.url,
			"--max-arquivos",
			"2.5",
		]);
		assert.equal(fracionado.codigo, 2);
		assert.match(
			fracionado.erros,
			/^Erro: O teto de arquivos precisa ser um número inteiro/,
		);
	});

	test("--concorrencia limita as requisições simultâneas em cada site", async () => {
		const grande = () => {
			const site = { "/": "" };
			for (let i = 0; i < 30; i++) {
				site[`/p${i}.html`] = `<p>${i}</p>`;
				site["/"] += `<a href="/p${i}.html">${i}</a>`;
			}
			return site;
		};
		for (const [n, argumentos] of [
			[2, ["--concorrencia", "2"]],
			[6, ["--concorrencia", "6"]],
			[4, []], // o padrão
		]) {
			const previa = await subirSite(grande(), { atrasoMs: 15 });
			const atual = await subirSite(grande(), { atrasoMs: 15 });
			const cli = await rodar([previa.url, atual.url, ...argumentos]);
			assert.equal(cli.codigo, 0, cli.saida + cli.erros);
			assert.equal(previa.picoSimultaneas, n, `prévia com ${n}`);
			assert.equal(atual.picoSimultaneas, n, `atual com ${n}`);
		}
	});

	test("--lista aceita um endereço http", async () => {
		const previa = await subirSite({ ...siteBase(), "/solto.txt": "a\n" });
		const atual = await subirSite({ ...siteBase(), "/solto.txt": "b\n" });
		const ci = await subirSite({
			"/publicados.txt": "index.html\nsolto.txt\n",
			"/publicados.json": {
				corpo: JSON.stringify({ files: [{ name: "solto.txt" }] }),
				tipo: "application/json",
			},
		});
		for (const arquivo of ["publicados.txt", "publicados.json"]) {
			const cli = await rodar([
				previa.url,
				atual.url,
				"--json",
				"--lista",
				`${ci.url}/${arquivo}`,
			]);
			assert.equal(cli.codigo, 1, cli.erros);
			const relatorio = JSON.parse(cli.saida);
			assert.deepEqual(caminhos(relatorio.diferentes), ["/solto.txt"]);
			assert.equal(relatorio.diferentes[0].origem, "lista");
		}
		assert.deepEqual(ci.pedidos, ["/publicados.txt", "/publicados.json"]);
	});

	test("--lista por endereço: 404, fora do ar e lenta demais dão erro claro, saída 2", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const ci = await subirSite({ "/lenta.txt": { nuncaResponde: true } });

		const sumiu = await rodar([
			previa.url,
			atual.url,
			"--lista",
			`${ci.url}/nao-tem.txt`,
		]);
		assert.equal(sumiu.codigo, 2);
		assert.match(
			sumiu.erros,
			/^Erro: Não consegui baixar a lista \(404\): http/,
		);
		assert.equal(sumiu.saida, "");

		const foraDoAr = await rodar([
			previa.url,
			atual.url,
			"--lista",
			"http://127.0.0.1:9/l.txt",
		]);
		assert.equal(foraDoAr.codigo, 2);
		assert.match(foraDoAr.erros, /^Erro: Não consegui baixar a lista \(/);

		const lenta = await rodar([
			previa.url,
			atual.url,
			"--tempo-limite",
			"0.2",
			"--lista",
			`${ci.url}/lenta.txt`,
		]);
		assert.equal(lenta.codigo, 2);
		assert.match(
			lenta.erros,
			/^Erro: Não consegui baixar a lista \(tempo esgotado \(0\.2 s\)\)/,
		);
	});

	test("--lista por endereço tem teto de tamanho", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const ci = await subirSite({
			"/enorme.txt": "arquivo-de-enchimento.txt\n".repeat(420_000), // quase 11 MB
		});
		const cli = await rodar([
			previa.url,
			atual.url,
			"--lista",
			`${ci.url}/enorme.txt`,
		]);
		assert.equal(cli.codigo, 2);
		assert.match(cli.erros, /^Erro: A lista passa de 10 MB: http/);
		assert.deepEqual(previa.pedidos, [], "não chega a conferir o site");
	});
});

describe("cuidados com o que vem de fora", () => {
	test("primeira linha diferente sai entre crases, sem caractere de controle", async () => {
		const previa = await subirSite({
			"/": "<img src=x onerror=alert(1)> @time [x](http://e.x) \u001b[31mvermelho\u001b[0m\r‮fim ``` `\n",
		});
		const atual = await subirSite({ "/": "<p>simples</p>\n" });
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		const texto = formatarTexto(relatorio);
		assert.ok(
			texto.includes(
				"        prévia: ```` <img src=x onerror=alert(1)> @time [x](http://e.x) \\u{1b}[31mvermelho\\u{1b}[0m\\u{d}\\u{202e}fim ``` ` ````\n",
			),
			texto,
		);
		assert.ok(texto.includes("        atual:  `<p>simples</p>`\n"), texto);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: é o que o teste procura
		assert.doesNotMatch(texto, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/);
		// No JSON o trecho fica como veio (o JSON.stringify já escapa o controle).
		assert.ok(
			relatorio.diferentes[0].primeiraDiferenca.previa.includes("\u001b[31m"),
		);
	});

	test("usuário e senha do endereço não aparecem no relatório e viram Authorization", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase());
		const comSenha = (site) =>
			site.url.replace("http://", "http://ana:s3nh%40secreta@");
		const cli = await rodar([comSenha(previa), comSenha(atual)]);
		assert.equal(cli.codigo, 0, cli.saida + cli.erros);
		assert.doesNotMatch(cli.saida + cli.erros, /s3nh|secreta|ana:/);
		assert.match(cli.saida, new RegExp(`prévia: ${previa.url}/\\n`));
		const esperado = `Basic ${Buffer.from("ana:s3nh@secreta").toString("base64")}`;
		assert.deepEqual([...previa.autorizacoes], [esperado]);
		assert.deepEqual([...atual.autorizacoes], [esperado]);

		const json = await rodar([comSenha(previa), atual.url, "--json"]);
		assert.doesNotMatch(json.saida, /s3nh|secreta|ana/);
		assert.deepEqual(
			[...atual.autorizacoes],
			[esperado],
			"o outro lado não recebe a senha",
		);
	});

	test("senha não vaza em mensagem de erro", async () => {
		const atual = await subirSite(siteBase());
		const invalido = await rodar(["ftp://ana:s3nha@exemplo.com", atual.url]);
		assert.equal(invalido.codigo, 2);
		assert.match(invalido.erros, /ftp:\/\/\*\*\*@exemplo\.com/);
		assert.doesNotMatch(invalido.erros, /s3nha/);

		const lista = await rodar([
			atual.url,
			atual.url,
			"--lista",
			`${atual.url.replace("http://", "http://ana:s3nha@")}/nao-tem.txt`,
		]);
		assert.equal(lista.codigo, 2);
		assert.doesNotMatch(lista.erros, /s3nha/);
		assert.match(lista.erros, /\(404\): http:\/\/\*\*\*@127\.0\.0\.1/);
		assert.equal(
			mascararCredenciais("https://u:p@a.b/c@d"),
			"https://***@a.b/c@d",
		);
		assert.equal(mascararCredenciais("https://a.b/c@d"), "https://a.b/c@d");
	});

	test("redirecionamento com usuário e senha no destino não vaza nem quebra", async () => {
		const montar = (porta) => ({
			"/": '<a href="/vai">v</a>',
			"/vai": {
				status: 302,
				destino: `http://u:segredo@127.0.0.1:${porta}/chegou`,
			},
			"/chegou": { corpo: "<p>chegou</p>", tipo: TIPOS.html },
		});
		const previa = await subirSite({});
		const atual = await subirSite({});
		previa.arquivos = montar(new URL(previa.url).port);
		atual.arquivos = montar(new URL(atual.url).port);
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 0, JSON.stringify(relatorio.erros));
		assert.doesNotMatch(JSON.stringify(relatorio), /segredo/);
	});

	test("lista: '..' que sai do site é recusado; o que fica dentro é resolvido", async () => {
		assert.deepEqual(lerLista("a/../b.txt\n./c/./d.txt\na/b/../../e.txt\n"), [
			"/b.txt",
			"/c/d.txt",
			"/e.txt",
		]);
		for (const ruim of [
			"../fora.txt",
			"a/../../fora.txt",
			"%2e%2e/fora.txt",
			"..\\fora.txt",
			"/..",
		]) {
			assert.throws(
				() => lerLista(`ok.txt\n${ruim}\n`),
				/sai do site com "\.\."/,
				ruim,
			);
		}

		// Com a base numa subpasta, nada da lista é buscado fora dela.
		const pasta = await mkdtemp(join(tmpdir(), "comparar-sites-"));
		try {
			const site = await subirSite({
				"/v2/": "<p>início</p>",
				"/segredo.txt": "fora da base",
			});
			const arquivoLista = join(pasta, "lista.txt");
			await writeFile(arquivoLista, "../segredo.txt\n");
			const cli = await rodar([
				`${site.url}/v2`,
				`${site.url}/v2`,
				"--lista",
				arquivoLista,
			]);
			assert.equal(cli.codigo, 2);
			assert.match(cli.erros, /^Erro: Caminho da lista sai do site/);
			assert.deepEqual(site.pedidos, []);
		} finally {
			await rm(pasta, { recursive: true, force: true });
		}
	});
});

describe("outros casos", () => {
	test("página de erro com conteúdo diferente gera aviso; no modo estrito é diferença", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite(siteBase(), {
			paginaDeErro: "<h1>Página não encontrada</h1><a href='/'>Início</a>",
		});
		const comum = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(comum.codigoDeSaida, 0);
		assert.equal(comum.enderecoInexistente.conteudoIgual, false);
		assert.equal(comum.avisos.length, 1);
		assert.match(comum.avisos[0], /página de erro .* conteúdo diferente/);

		const estrito = await comparar({
			previa: previa.url,
			atual: atual.url,
			estrito: true,
			...RAPIDO,
		});
		assert.equal(estrito.resultado, "diferente");
		assert.equal(estrito.codigoDeSaida, 1);

		const iguais = await comparar({
			previa: previa.url,
			atual: previa.url,
			estrito: true,
			...RAPIDO,
		});
		assert.equal(iguais.enderecoInexistente.conteudoIgual, true);
		assert.equal(iguais.codigoDeSaida, 0);
	});

	test("arquivo minificado: o trecho mostrado contém a diferença", async () => {
		const linha = (cor) =>
			`${"a{b:c}".repeat(100)}x{cor:${cor}}${"d{e:f}".repeat(100)}\n`;
		const previa = await subirSite({
			"/": "<p>oi</p>",
			"/m.css": linha("azul"),
		});
		const atual = await subirSite({
			"/": "<p>oi</p>",
			"/m.css": linha("verde"),
		});
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			lista: ["/m.css"],
			...RAPIDO,
		});
		const d = relatorio.diferentes[0].primeiraDiferenca;
		assert.equal(d.linha, 1);
		assert.equal(d.coluna, 607);
		assert.notEqual(d.previa, d.atual);
		assert.match(d.previa, /^….*x\{cor:azul\}.*…$/);
		assert.match(d.atual, /^….*x\{cor:verde\}.*…$/);
		assert.match(formatarTexto(relatorio), /linha 1, coluna 607:/);
	});

	test("CRLF contra LF: o \\r aparece no relatório", async () => {
		const previa = await subirSite({ "/": "<p>um</p>\r\n<p>dois</p>\r\n" });
		const atual = await subirSite({ "/": "<p>um</p>\n<p>dois</p>\n" });
		const texto = formatarTexto(
			await comparar({ previa: previa.url, atual: atual.url, ...RAPIDO }),
		);
		assert.ok(texto.includes("        prévia: `<p>um</p>\\u{d}`\n"), texto);
		assert.ok(texto.includes("        atual:  `<p>um</p>`\n"), texto);
	});

	test("redirecionamento para o mesmo endereço absoluto, nos dois lados, é igual", async () => {
		const atual = await subirSite({
			"/": '<a href="/antigo">x</a>',
			"/novo": { corpo: "<p>novo</p>", tipo: TIPOS.html },
		});
		atual.arquivos["/antigo"] = { destino: `${atual.url}/novo` };
		const previa = await subirSite({
			"/": '<a href="/antigo">x</a>',
			"/novo": { corpo: "<p>novo</p>", tipo: TIPOS.html },
			"/antigo": { destino: `${atual.url}/novo` },
		});
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			estrito: true,
			...RAPIDO,
		});
		assert.equal(
			relatorio.codigoDeSaida,
			0,
			JSON.stringify(relatorio, null, 1),
		);
		assert.deepEqual(caminhos(relatorio.iguais), ["/", "/antigo"]);
		assert.equal(
			relatorio.iguais[1].previa.sha256,
			relatorio.iguais[1].atual.sha256,
		);
		assert.deepEqual(relatorio.iguais[1].previa.redirecionamentos, ["/novo"]);
		// A prévia buscou o destino nela mesma, não no site atual.
		assert.ok(previa.pedidos.includes("/novo"));
	});

	test("extrairLinks: srcset com vírgula no endereço, entidades e xlink:href", () => {
		const em = (html) =>
			extrairLinks(html, "html", new URL("https://exemplo.com/dir/p.html"))
				.map((u) => u.replace("https://exemplo.com", ""))
				.sort();
		assert.deepEqual(
			em(
				'<img srcset="/img/w_100,h_50/a.png 1x, /img/w_200,h_100/a.png 2x,b.png, data:image/png;base64,AAAA 3x">',
			),
			["/dir/b.png", "/img/w_100,h_50/a.png", "/img/w_200,h_100/a.png"],
		);
		assert.deepEqual(em('<img srcset="a.png 1x,b.png 2x">'), [
			"/dir/a.png",
			"/dir/b.png",
		]);
		assert.deepEqual(
			em(
				'<div style="background:url(&quot;f.png&quot;)"></div><a href="g&#x2F;h.html?a=1&amp;b=2">x</a><p style="x:url(&#39;i.png&#39;)">',
			),
			["/dir/f.png", "/dir/g/h.html?a=1&b=2", "/dir/i.png"],
		);
		assert.deepEqual(em('<svg><use xlink:href="icones.svg#seta"/></svg>'), [
			"/dir/icones.svg",
		]);
	});

	test("robots.txt, sitemap.xml e favicon.ico são conferidos mesmo sem link", async () => {
		const previa = await subirSite(siteBase());
		const atual = await subirSite({
			...siteBase(),
			"/robots.txt": "User-agent: *\n",
			"/favicon.ico": PNG,
		});
		const relatorio = await comparar({
			previa: previa.url,
			atual: atual.url,
			...RAPIDO,
		});
		assert.equal(relatorio.codigoDeSaida, 1);
		assert.deepEqual(caminhos(relatorio.faltamNaPrevia), [
			"/favicon.ico",
			"/robots.txt",
		]);
		// O que nenhum lado tem (sitemap.xml) não aparece.
		assert.deepEqual(relatorio.ausentesNosDois, []);
		assert.equal(relatorio.resumo.total, 11);

		const semRastreio = await comparar({
			previa: previa.url,
			atual: atual.url,
			rastrear: false,
			...RAPIDO,
		});
		assert.equal(semRastreio.resumo.total, 1);
	});

	test("--tempo-limite grande demais é erro de uso, não tempo esgotado", async () => {
		const site = await subirSite({ "/": "<p>oi</p>" });
		const cli = await rodar([site.url, site.url, "--tempo-limite", "3000000"]);
		assert.equal(cli.codigo, 2);
		assert.ok(
			cli.erros.startsWith(
				"Erro: --tempo-limite não pode passar de 2147483 segundos.",
			),
			cli.erros,
		);
		await assert.rejects(
			comparar({ previa: site.url, atual: site.url, tempoLimiteMs: 3e9 }),
			/não pode passar de 2147483 segundos/,
		);
		const noLimite = await rodar([
			site.url,
			site.url,
			"--tempo-limite",
			"2147483",
		]);
		assert.equal(noLimite.codigo, 0, noLimite.erros);
	});

	test("--salvar-json em pasta que não existe: o relatório sai mesmo assim, saída 2", async () => {
		const site = await subirSite({ "/": "<p>oi</p>" });
		const cli = await rodar([
			site.url,
			site.url,
			"--salvar-json",
			join(tmpdir(), "comparar-sites-nao-existe", "x", "r.json"),
		]);
		assert.equal(cli.codigo, 2);
		assert.match(cli.saida, /Resultado: TUDO IGUAL/);
		assert.match(cli.erros, /^Erro: não consegui gravar o JSON em /);
		assert.doesNotMatch(cli.erros, /Erro inesperado|\n\s+at /);
	});

	test("lerLista aceita os outros nomes de campo do JSON", () => {
		const esperado = ["/a.html", "/b.css"];
		for (const lista of ["arquivos", "files", "publicados", "assets"]) {
			for (const campo of [
				"caminho",
				"path",
				"arquivo",
				"file",
				"nome",
				"name",
			]) {
				assert.deepEqual(
					lerLista(
						JSON.stringify({
							[lista]: [{ [campo]: "a.html" }, { [campo]: "b.css" }],
						}),
					),
					esperado,
					`${lista} / ${campo}`,
				);
			}
		}
	});

	test("-h é o mesmo que --ajuda", async () => {
		const cli = await rodar(["-h"]);
		assert.equal(cli.codigo, 0);
		assert.match(cli.saida, /^Uso: node scripts\/comparar-sites\.mjs/);
		assert.match(cli.saida, /--ajuda, -h/);
	});
});
