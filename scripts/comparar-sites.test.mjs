// Testes da ferramenta de comparação, com dois servidores HTTP locais.
//   node --test scripts/comparar-sites.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
 * status, tipo, corpo, destino, atrasoMs). Guarda quantas requisições chegou a
 * atender ao mesmo tempo, para conferir o limite de concorrência.
 */
async function subirSite(arquivos, { atrasoMs = 0 } = {}) {
	const estado = { arquivos, simultaneas: 0, picoSimultaneas: 0, pedidos: [] };
	const servidor = createServer((pedido, resposta) => {
		const caminho = decodeURIComponent(
			new URL(pedido.url, "http://local").pathname,
		);
		estado.pedidos.push(caminho);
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
				resposta.end(`<h1>Não encontrado em ${estado.nome}</h1>`);
				return;
			}
			if (item.nuncaResponde) return;
			if (item.destino) {
				resposta.writeHead(item.status ?? 301, { location: item.destino });
				resposta.end();
				return;
			}
			const extensao = caminho.endsWith("/")
				? "html"
				: caminho.split(".").pop();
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
	estado.nome = estado.url;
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
			"/css/site.css",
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
		assert.deepEqual(caminhos(relatorio.diferentes), ["/css/site.css"]);
		const [item] = relatorio.diferentes;
		assert.match(item.motivos[0], /conteúdo diferente/);
		assert.deepEqual(item.primeiraDiferenca, {
			linha: 2,
			previa: ".topo { background: red; }",
			atual: ".topo { background: blue; }",
		});
		assert.notEqual(item.previa.sha256, item.atual.sha256);
		assert.equal(relatorio.iguais.length, 7);

		const cli = await rodarCli([previa.url, atual.url]);
		assert.equal(cli.codigo, 1, cli.saida + cli.erros);
		assert.match(cli.saida, /DIFERENTES \(1\)\n {2}\/css\/site\.css\n/);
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
			chaveDe(new URL("https://previa.exemplo.dev/a/b.png?v=1"), bases),
			"/a/b.png",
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
