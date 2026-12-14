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
	classify,
	compare,
	extractLinks,
	formatText,
	keyFor,
	prepareBase,
	readList,
	redactCredentials,
	run,
} from "./compare-sites.mjs";

const SCRIPT = fileURLToPath(new URL("./compare-sites.mjs", import.meta.url));

const TYPES = {
	html: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	png: "image/png",
	txt: "text/plain; charset=utf-8",
};

const PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

function baseSite() {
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

const servers = [];

async function startSite(
	files,
	{ delayMs = 0, errorPage = "<h1>Não encontrado</h1>" } = {},
) {
	const state = {
		files,
		concurrent: 0,
		peakConcurrency: 0,
		requests: [],
		authorizations: new Set(),
	};
	const server = createServer((requestInfo, response) => {
		const address = new URL(requestInfo.url, "http://local");
		const withoutQuery = decodeURIComponent(address.pathname);
		const withQuery = withoutQuery + address.search;
		const path =
			address.search !== "" && Object.hasOwn(state.files, withQuery)
				? withQuery
				: withoutQuery;
		state.requests.push(withoutQuery);
		if (requestInfo.headers.authorization)
			state.authorizations.add(requestInfo.headers.authorization);
		state.concurrent++;
		state.peakConcurrency = Math.max(state.peakConcurrency, state.concurrent);
		response.on("close", () => {
			state.concurrent--;
		});
		const raw = state.files[path];
		const item =
			raw !== undefined && (typeof raw === "string" || Buffer.isBuffer(raw))
				? { body: raw }
				: raw;
		const respond = () => {
			if (item === undefined) {
				response.writeHead(404, { "content-type": TYPES.html });
				response.end(errorPage);
				return;
			}
			if (item.neverResponds) return;
			if (item.destination) {
				response.writeHead(item.status ?? 301, { location: item.destination });
				response.end();
				return;
			}
			const extension = withoutQuery.endsWith("/")
				? "html"
				: withoutQuery.split(".").pop();
			response.writeHead(item.status ?? 200, {
				"content-type":
					item.type ?? TYPES[extension] ?? "application/octet-stream",
			});
			response.end(item.body ?? "");
		};
		const delay = item?.delayMs ?? delayMs;
		if (delay > 0) setTimeout(respond, delay);
		else respond();
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	servers.push(server);
	state.url = `http://127.0.0.1:${server.address().port}`;
	return state;
}

after(async () => {
	for (const server of servers) {
		server.closeAllConnections();
		await new Promise((ok) => server.close(ok));
	}
});

const paths = (items) => items.map((item) => item.path);
const FAST = { retryDelayMs: 1 };

async function invoke(args) {
	const text = { output: "", errors: "" };
	const code = await run(args, {
		output: { write: (t) => (text.output += t) },
		errors: { write: (t) => (text.errors += t) },
	});
	return { code, ...text };
}

function runCli(args) {
	return new Promise((ok, fail) => {
		const child = spawn(process.execPath, [SCRIPT, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		let errors = "";
		child.stdout.on("data", (d) => {
			output += d;
		});
		child.stderr.on("data", (d) => {
			errors += d;
		});
		child.on("error", fail);
		child.on("close", (code) => ok({ code, output, errors }));
	});
}

describe("pronto quando", () => {
	test("dois endereços iguais dão tudo igual e saída zero", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());

		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.result, "match");
		assert.equal(report.exitCode, 0);
		assert.deepEqual(paths(report.matches), [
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
		for (const group of [
			"differencesFound",
			"missingInPreview",
			"missingInCurrent",
			"errors",
			"missingInBoth",
		]) {
			assert.deepEqual(report[group], [], group);
		}
		assert.deepEqual(report.warnings, []);

		const cli = await runCli([preview.url, current.url]);
		assert.equal(cli.code, 0, cli.output + cli.errors);
		assert.match(cli.output, /Resultado: TUDO IGUAL — 9 iguais, 0 diferentes/);
		assert.match(cli.output, /IGUAIS \(9\)/);
	});

	test("com um arquivo alterado, aponta o arquivo e sai com erro", async () => {
		const changed = baseSite();
		changed["/css/site.css"] =
			"body { margin: 0; }\n.topo { background: red; }\n";
		const preview = await startSite(changed);
		const current = await startSite({
			...baseSite(),
			"/img/fundo.png": undefined,
		});
		delete current.files["/img/fundo.png"];
		current.files["/css/site.css"] =
			"body { margin: 0; }\n.topo { background: blue; }\n";

		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.result, "different");
		assert.equal(report.exitCode, 1);
		assert.deepEqual(paths(report.differencesFound), ["/css/site.css?v=3"]);
		const [item] = report.differencesFound;
		assert.match(item.reasons[0], /conteúdo diferente/);
		assert.deepEqual(item.firstDifference, {
			line: 2,
			column: 21,
			preview: ".topo { background: red; }",
			current: ".topo { background: blue; }",
		});
		assert.notEqual(item.preview.sha256, item.current.sha256);
		assert.equal(report.matches.length, 7);

		const cli = await runCli([preview.url, current.url]);
		assert.equal(cli.code, 1, cli.output + cli.errors);
		assert.match(cli.output, /DIFERENTES \(1\)\n {2}\/css\/site\.css\?v=3\n/);
		assert.match(cli.output, /primeira diferença na linha 2/);
		assert.match(cli.output, /Resultado: HÁ DIFERENÇA/);
	});

	test("arquivo binário alterado também é apontado", async () => {
		const preview = await startSite({
			...baseSite(),
			"/img/logo.png": Buffer.concat([PNG, Buffer.from([0])]),
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.differencesFound), ["/img/logo.png"]);
		assert.equal(report.differencesFound[0].firstDifference, undefined);
		assert.equal(report.exitCode, 1);
	});

	test("com um arquivo faltando na prévia, aponta o que falta", async () => {
		const withoutLogo = baseSite();
		delete withoutLogo["/img/logo@2x.png"];
		const preview = await startSite(withoutLogo);
		const current = await startSite(baseSite());

		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 1);
		assert.deepEqual(paths(report.missingInPreview), ["/img/logo%402x.png"]);
		assert.deepEqual(report.missingInCurrent, []);
		assert.deepEqual(report.differencesFound, []);
		assert.equal(report.missingInPreview[0].preview.status, 404);
		assert.equal(report.missingInPreview[0].current.status, 200);

		const cli = await runCli([preview.url, current.url]);
		assert.equal(cli.code, 1);
		assert.match(
			cli.output,
			/FALTAM NA PRÉVIA \(1\) — existem no site atual e não na prévia\n {2}\/img\/logo%402x\.png {2}\(prévia 404, atual 200\)/,
		);
	});

	test("página que só existe no site atual é achada pelo rastreio do site atual", async () => {
		const preview = await startSite(baseSite());
		const added = baseSite();
		added["/"] = added["/"].replace(
			"</body>",
			'<a href="/promocao.html">Promoção</a></body>',
		);
		added["/promocao.html"] = '<!doctype html><img src="/img/promo.png">';
		added["/img/promo.png"] = PNG;
		const current = await startSite(added);

		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.missingInPreview), [
			"/img/promo.png",
			"/promocao.html",
		]);
		assert.deepEqual(paths(report.differencesFound), ["/"]);
		assert.equal(report.exitCode, 1);
	});

	test("arquivo que falta no site atual aparece no outro grupo", async () => {
		const withoutContact = baseSite();
		delete withoutContact["/contato.html"];
		const preview = await startSite(baseSite());
		const current = await startSite(withoutContact);
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.missingInCurrent), ["/contato.html"]);
		assert.deepEqual(report.missingInPreview, []);
		assert.equal(report.exitCode, 1);
	});
});

describe("lista do CI", () => {
	test("arquivo que está só na lista (sem link) é conferido", async () => {
		const withExtra = () => ({
			...baseSite(),
			"/downloads/tabela.txt": "preços\n",
		});
		const preview = await startSite(withExtra());
		const current = await startSite(withExtra());
		current.files["/downloads/tabela.txt"] = "preços novos\n";

		const withoutList = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(
			withoutList.exitCode,
			0,
			"sem a lista o arquivo solto não é achado",
		);

		const list = readList("index.html\ndownloads/tabela.txt\n");
		const withList = await compare({
			preview: preview.url,
			current: current.url,
			list,
			...FAST,
		});
		assert.deepEqual(paths(withList.differencesFound), [
			"/downloads/tabela.txt",
		]);
		assert.equal(withList.differencesFound[0].source, "list");
		assert.deepEqual(paths(withList.missingInBoth), ["/index.html"]);
		assert.equal(withList.exitCode, 1);
	});

	test("--no-crawl confere só a lista e a página inicial", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			list: ["/js/app.js"],
			crawl: false,
			...FAST,
		});
		assert.deepEqual(paths(report.matches), ["/", "/js/app.js"]);
	});

	test("pela linha de comando, com --list, --json e --save-json", async () => {
		const directory = await mkdtemp(join(tmpdir(), "compare-sites-"));
		try {
			const preview = await startSite({ ...baseSite(), "/solto.txt": "a\n" });
			const current = await startSite({ ...baseSite(), "/solto.txt": "b\n" });
			const listFile = join(directory, "publicados.json");
			const jsonFile = join(directory, "resultado.json");
			await writeFile(listFile, JSON.stringify({ files: ["solto.txt"] }));

			const cli = await runCli([
				preview.url,
				current.url,
				"--list",
				listFile,
				"--json",
				"--save-json",
				jsonFile,
			]);
			assert.equal(cli.code, 1, cli.errors);
			const printed = JSON.parse(cli.output);
			assert.deepEqual(paths(printed.differencesFound), ["/solto.txt"]);
			assert.equal(printed.summary.differencesFound, 1);
			assert.equal(printed.summary.matches, 9);
			assert.deepEqual(JSON.parse(await readFile(jsonFile, "utf8")), printed);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("lerLista aceita texto e JSON", () => {
		const expected = ["/index.html", "/img/a%20b.png", "/css/site.css"];
		assert.deepEqual(
			readList(
				"# publicados\nindex.html\n\n./img/a b.png\r\n/css/site.css\nindex.html\n",
			),
			expected,
		);
		assert.deepEqual(
			readList('["index.html", "img/a b.png", "css\\\\site.css"]'),
			expected,
		);
		assert.deepEqual(
			readList(
				'{"arquivos":[{"caminho":"index.html"},{"path":"img/a b.png"},{"arquivo":"css/site.css"}]}',
			),
			expected,
		);
		assert.throws(() => readList('{"outra":1}'), /arquivos/);
		assert.throws(() => readList("[1]"), /sem caminho/);
	});
});

describe("resposta", () => {
	test("redirecionamento interno com o mesmo conteúdo é igual, com observação", async () => {
		const withRedirect = baseSite();
		withRedirect["/contato"] = {
			body: withRedirect["/contato.html"],
			type: TYPES.html,
		};
		withRedirect["/contato.html"] = { status: 307, destination: "/contato" };
		const preview = await startSite(withRedirect);
		const current = await startSite(baseSite());

		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		const item = report.matches.find((i) => i.path === "/contato.html");
		assert.deepEqual(item.preview.redirects, ["/contato"]);
		assert.match(
			item.notes[0],
			/redirecionamento diferente \(prévia vai para \/contato, atual responde direto\)/,
		);

		const strict = await compare({
			preview: preview.url,
			current: current.url,
			strict: true,
			...FAST,
		});
		assert.deepEqual(paths(strict.differencesFound), ["/contato.html"]);
		assert.equal(strict.exitCode, 1);
	});

	test("redirecionamento para fora do site compara o destino, sem sair do site", async () => {
		const outside = await startSite({ "/": "não devia ser buscado" });
		const createSite = (destination) => {
			const site = baseSite();
			site["/"] = site["/"].replace("</body>", '<a href="/zap">Zap</a></body>');
			site["/zap"] = { status: 302, destination };
			return site;
		};
		const preview = await startSite(createSite(`${outside.url}/a`));
		const match = await startSite(createSite(`${outside.url}/a`));
		const other = await startSite(createSite(`${outside.url}/b`));

		const same = await compare({
			preview: preview.url,
			current: match.url,
			...FAST,
		});
		assert.equal(same.exitCode, 0);
		assert.equal(
			same.matches.find((i) => i.path === "/zap").preview.externalTarget,
			`${outside.url}/a`,
		);

		const different = await compare({
			preview: preview.url,
			current: other.url,
			...FAST,
		});
		assert.deepEqual(paths(different.differencesFound), ["/zap"]);
		assert.match(
			different.differencesFound[0].reasons[0],
			/redireciona para lugares diferentes/,
		);
		assert.deepEqual(outside.requests, []);
	});

	test("resposta diferente que não é falta conta como diferença", async () => {
		const preview = await startSite({
			...baseSite(),
			"/js/app.js": { status: 403, body: "proibido" },
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.differencesFound), ["/js/app.js"]);
		assert.match(
			report.differencesFound[0].reasons[0],
			/prévia 403, atual 200/,
		);
	});

	test("tipo de conteúdo diferente é observação; no modo estrito é diferença", async () => {
		const preview = await startSite({
			...baseSite(),
			"/js/app.js": {
				body: "console.log('oi');\n",
				type: "application/javascript",
			},
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.match(
			report.matches.find((i) => i.path === "/js/app.js").notes[0],
			/tipo de conteúdo diferente/,
		);
		const strict = await compare({
			preview: preview.url,
			current: current.url,
			strict: true,
			...FAST,
		});
		assert.deepEqual(paths(strict.differencesFound), ["/js/app.js"]);
	});

	test("link quebrado nos dois lados não é diferença, mas aparece", async () => {
		const broken = () => {
			const site = baseSite();
			site["/"] = site["/"].replace(
				"</body>",
				'<img src="/img/sumiu.png"></body>',
			);
			return site;
		};
		const preview = await startSite(broken());
		const current = await startSite(broken());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.deepEqual(paths(report.missingInBoth), ["/img/sumiu.png"]);
		assert.match(formatText(report), /AUSENTES NOS DOIS \(1\)/);
	});

	test("site que responde 200 para endereço inexistente gera aviso", async () => {
		const preview = await startSite({
			...baseSite(),
			"/__compare-sites-endereco-que-nao-existe": "<h1>início</h1>",
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.equal(report.warnings.length, 2);
		assert.match(
			report.warnings[0],
			/A prévia responde 200 para um endereço que não existe/,
		);
		assert.match(report.warnings[1], /prévia 200, atual 404/);
		assert.equal(report.missingUrl.current.status, 404);
	});
	test("num site que responde 200 para tudo, o arquivo que falta ganha uma pista", async () => {
		const start = baseSite()["/"];
		const withoutScript = baseSite();
		delete withoutScript["/js/app.js"];
		const preview = await startSite(withoutScript);
		preview.files = new Proxy(withoutScript, {
			get: (target, key) => target[key] ?? start,
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.differencesFound), ["/js/app.js"]);
		assert.match(
			report.differencesFound[0].notes.at(-1),
			/provavelmente o arquivo falta na prévia/,
		);
		assert.match(formatText(report), /obs\.: a prévia devolveu aqui/);
	});
});

describe("limites", () => {
	test("respeita o limite de concorrência em cada site", async () => {
		const large = () => {
			const site = { "/": "" };
			for (let i = 0; i < 30; i++) {
				site[`/p${i}.html`] = `<p>${i}</p>`;
				site["/"] += `<a href="/p${i}.html">${i}</a>`;
			}
			return site;
		};
		const preview = await startSite(large(), { delayMs: 15 });
		const current = await startSite(large(), { delayMs: 15 });
		const report = await compare({
			preview: preview.url,
			current: current.url,
			concurrency: 3,
			...FAST,
		});
		assert.equal(report.summary.matches, 31);
		assert.equal(preview.peakConcurrency, 3);
		assert.equal(current.peakConcurrency, 3);
	});

	test("tempo esgotado vira conferência incompleta, com saída 2", async () => {
		const preview = await startSite({
			...baseSite(),
			"/js/app.js": { neverResponds: true },
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			timeoutMs: 150,
			retries: 2,
			...FAST,
		});
		assert.equal(report.result, "incomplete");
		assert.equal(report.exitCode, 2);
		assert.deepEqual(paths(report.errors), ["/js/app.js"]);
		assert.deepEqual(report.errors[0].reasons, [
			"prévia: tempo esgotado (0.15 s)",
		]);
		assert.equal(
			preview.requests.filter((p) => p === "/js/app.js").length,
			2,
			"tenta de novo uma vez",
		);
		assert.match(
			formatText(report),
			/NÃO DEU PARA CONFERIR \(1\)[\s\S]*Resultado: CONFERÊNCIA INCOMPLETA/,
		);
	});

	test("endereço fora do ar vira erro, sem travar", async () => {
		const current = await startSite(baseSite());
		const report = await compare({
			preview: "http://127.0.0.1:9",
			current: current.url,
			retries: 1,
			...FAST,
		});
		assert.equal(report.exitCode, 2);
		assert.ok(paths(report.errors).includes("/"));
		assert.match(report.errors[0].reasons[0], /^prévia: /);
	});

	test("falha passageira (503) é tentada de novo", async () => {
		let calls = 0;
		const preview = await startSite(baseSite());
		const original = preview.files["/js/app.js"];
		Object.defineProperty(preview.files, "/js/app.js", {
			get: () => (calls++ === 0 ? { status: 503, body: "ocupado" } : original),
		});
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.equal(calls, 2);
	});

	test("teto de arquivos: avisa e marca como incompleto", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			maxFiles: 4,
			...FAST,
		});
		assert.equal(report.summary.total, 4);
		assert.ok(report.summary.unchecked >= 1);
		assert.equal(report.exitCode, 2);
		assert.match(report.warnings.at(-1), /teto de 4 arquivos/);
	});

	test("laço de redirecionamento não trava", async () => {
		const loop = () => ({
			"/": '<a href="/a">a</a>',
			"/a": { destination: "/b" },
			"/b": { destination: "/a" },
		});
		const preview = await startSite(loop());
		const current = await startSite(loop());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.errors), ["/a"]);
		assert.match(report.errors[0].reasons[0], /redirecionamentos demais/);
	});
});

describe("linha de comando", () => {
	const capture = () => {
		const text = { output: "", errors: "" };
		return {
			text,
			streams: {
				output: { write: (t) => (text.output += t) },
				errors: { write: (t) => (text.errors += t) },
			},
		};
	};

	test("uso errado sai com 2 e mostra a ajuda", async () => {
		for (const args of [
			[],
			["https://a.exemplo"],
			["a", "b"],
			["https://a.exemplo", "ftp://b.exemplo"],
			["https://a.exemplo", "https://b.exemplo", "--nao-existe"],
			["https://a.exemplo", "https://b.exemplo", "--concurrency", "zero"],
			["https://a.exemplo", "https://b.exemplo", "--list", "/nao/existe.txt"],
		]) {
			const { text, streams } = capture();
			assert.equal(await run(args, streams), 2, args.join(" "));
			assert.match(text.errors, /^Erro: /);
			assert.match(text.errors, /Uso: node scripts\/compare-sites\.mjs/);
			assert.equal(text.output, "");
		}
	});

	test("--help sai com 0", async () => {
		const { text, streams } = capture();
		assert.equal(await run(["--help"], streams), 0);
		assert.match(text.output, /^Uso: /);
	});

	test("roda também pela entrada padrão (curl ... | node)", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const code = await readFile(SCRIPT);
		const result = await new Promise((ok, fail) => {
			const child = spawn(
				process.execPath,
				["--input-type=module", "-", preview.url, current.url],
				{ stdio: ["pipe", "pipe", "inherit"] },
			);
			let output = "";
			child.stdout.on("data", (d) => {
				output += d;
			});
			child.on("error", fail);
			child.on("close", (c) => ok({ code: c, output }));
			child.stdin.end(code);
		});
		assert.equal(result.code, 0);
		assert.match(result.output, /Resultado: TUDO IGUAL/);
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
			extractLinks(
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
			extractLinks(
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
			prepareBase("https://previa.exemplo.dev", "a"),
			prepareBase("https://atual.exemplo.com/loja", "b"),
		];
		assert.equal(
			keyFor(new URL("https://previa.exemplo.dev/a/b.png?v=1#topo"), bases),
			"/a/b.png?v=1",
		);
		assert.equal(
			keyFor(new URL("https://atual.exemplo.com/loja?p=2"), bases),
			"/?p=2",
		);
		assert.equal(
			keyFor(new URL("https://atual.exemplo.com/loja/a b.png"), bases),
			"/a%20b.png",
		);
		assert.equal(keyFor(new URL("https://atual.exemplo.com/loja"), bases), "/");
		assert.equal(
			keyFor(new URL("https://atual.exemplo.com/outra/x"), bases),
			null,
		);
		assert.equal(keyFor(new URL("https://fora.exemplo/x"), bases), null);
	});

	test("link absoluto para o outro endereço é tratado como interno", async () => {
		const current = await startSite(baseSite());
		const pointing = baseSite();
		pointing["/"] = pointing["/"].replace(
			'href="/sobre/"',
			`href="${current.url}/sobre/"`,
		);
		pointing["/extra.html"] = "<p>extra</p>";
		current.files["/extra.html"] = "<p>extra</p>";
		pointing["/"] = pointing["/"].replace(
			"</body>",
			`<a href="${current.url}/extra.html">e</a></body>`,
		);
		const preview = await startSite(pointing);
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.ok(paths(report.matches).includes("/extra.html"));
		assert.deepEqual(paths(report.differencesFound), ["/"]);
	});

	test("site publicado numa subpasta", async () => {
		const inSubdirectory = (pathPrefix) =>
			Object.fromEntries(
				Object.entries({
					"/": '<a href="b.html">b</a><img src="i.png">',
					"/b.html": "<p>b</p>",
					"/i.png": PNG,
				}).map(([c, v]) => [pathPrefix + c, v]),
			);
		const preview = await startSite(inSubdirectory("/v2"));
		const current = await startSite(inSubdirectory(""));
		const report = await compare({
			preview: `${preview.url}/v2`,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.deepEqual(paths(report.matches), ["/", "/b.html", "/i.png"]);
	});

	test("classificar: os dois com o mesmo erro do servidor não contam como iguais", () => {
		const side = {
			status: 500,
			redirects: [],
			sha256: "x",
			bytes: 1,
			type: "text/html",
		};
		assert.equal(classify(side, side).outcome, "error");
	});
});

describe("nada para comparar não é tudo igual", () => {
	test("página inicial 404 nos dois lados dá conferência incompleta, saída 2", async () => {
		const preview = await startSite({});
		const current = await startSite({});
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.result, "incomplete");
		assert.equal(report.exitCode, 2);
		assert.deepEqual(paths(report.missingInBoth), ["/"]);
		assert.match(
			report.warnings.join("\n"),
			/a página inicial não existe em nenhum dos dois endereços \(prévia 404, atual 404\)/,
		);

		const cli = await runCli([preview.url, current.url]);
		assert.equal(cli.code, 2, cli.output + cli.errors);
		assert.match(cli.output, /Resultado: CONFERÊNCIA INCOMPLETA/);
		assert.doesNotMatch(cli.output, /TUDO IGUAL/);
	});

	test("lista inteira ausente nos dois lados dá conferência incompleta, saída 2", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			list: readList("de-outro-site/a.txt\nde-outro-site/b.txt\n"),
			...FAST,
		});
		assert.equal(report.result, "incomplete");
		assert.equal(report.exitCode, 2);
		assert.equal(report.summary.missingInBoth, 2);
		assert.match(
			report.warnings.join("\n"),
			/nenhum dos 2 arquivos da lista existe em nenhum dos dois endereços/,
		);
		assert.match(formatText(report), /CONFERÊNCIA INCOMPLETA/);
	});

	test("lista com parte ausente nos dois continua valendo", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			list: readList("_headers\njs/app.js\n"),
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.deepEqual(report.warnings, []);
	});
});

describe("erro do servidor num lado só", () => {
	for (const status of [503, 429, 500, 502]) {
		test(`${status} que persiste na prévia dá conferência incompleta, saída 2`, async () => {
			const preview = await startSite({
				...baseSite(),
				"/js/app.js": { status, body: "fora do ar" },
			});
			const current = await startSite(baseSite());
			const report = await compare({
				preview: preview.url,
				current: current.url,
				...FAST,
			});
			assert.deepEqual(paths(report.errors), ["/js/app.js"]);
			assert.deepEqual(report.differencesFound, []);
			assert.equal(report.result, "incomplete");
			assert.equal(report.exitCode, 2);
			assert.match(
				report.errors[0].reasons[0],
				new RegExp(`^prévia: respondeu ${status} `),
			);
			assert.equal(
				preview.requests.filter((p) => p === "/js/app.js").length,
				2,
				"tenta de novo uma vez antes de desistir",
			);
		});
	}

	test("erro do servidor no site atual, com o arquivo ausente na prévia, também é incompleto", async () => {
		const withoutScript = baseSite();
		delete withoutScript["/js/app.js"];
		const preview = await startSite(withoutScript);
		const current = await startSite({
			...baseSite(),
			"/js/app.js": { status: 503, body: "fora do ar" },
		});
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.errors), ["/js/app.js"]);
		assert.deepEqual(report.errors[0].reasons, [
			"atual: respondeu 503 (erro do servidor)",
		]);
		assert.equal(report.exitCode, 2);
	});

	test("classificar: 403 contra 200 continua sendo diferença", () => {
		const side = (status) => ({
			status,
			redirects: [],
			sha256: "x",
			bytes: 1,
			type: "text/html",
		});
		assert.equal(classify(side(403), side(200)).outcome, "differs");
		assert.equal(classify(side(200), side(503)).outcome, "error");
		assert.equal(classify(side(404), side(429)).outcome, "error");
	});
});

describe("página de texto grande demais para rastrear", () => {
	const withLargePage = () => {
		const site = baseSite();
		site["/"] = site["/"].replace(
			"</body>",
			'<a href="/grande.html">Grande</a></body>',
		);
		site["/grande.html"] =
			`<!doctype html>\n${"<p>linha de enchimento</p>\n".repeat(81_000)}<a href="/so-a-grande-cita.html">x</a>\n`;
		site["/so-a-grande-cita.html"] = "<p>só a grande cita</p>";
		return site;
	};

	test("gera aviso e deixa a conferência incompleta, saída 2", async () => {
		const preview = await startSite(withLargePage());
		const current = await startSite(withLargePage());
		assert.ok(preview.files["/grande.html"].length > 2 * 1024 * 1024);
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.ok(paths(report.matches).includes("/grande.html"));
		assert.ok(!paths(report.matches).includes("/so-a-grande-cita.html"));
		assert.equal(report.result, "incomplete");
		assert.equal(report.exitCode, 2);
		assert.equal(report.summary.uncrawled, 1);
		assert.match(
			report.warnings.join("\n"),
			/\/grande\.html tem mais de 2 MB e os links de dentro não foram seguidos/,
		);
		const text = formatText(report);
		assert.match(text, /AVISOS[\s\S]*\/grande\.html tem mais de 2 MB/);
		assert.match(text, /Resultado: CONFERÊNCIA INCOMPLETA/);
	});

	test("sem rastreio não há o que avisar", async () => {
		const preview = await startSite(withLargePage());
		const current = await startSite(withLargePage());
		const report = await compare({
			preview: preview.url,
			current: current.url,
			list: ["/grande.html"],
			crawl: false,
			...FAST,
		});
		assert.equal(report.exitCode, 0);
		assert.deepEqual(report.warnings, []);
	});
});

describe("query string", () => {
	test("/lista?p=2 com conteúdo diferente nos dois lados é apontada", async () => {
		const createSite = (page2) => ({
			"/": '<a href="/lista?p=1">1</a> <a href="/lista?p=2">2</a> <a href="/lista">0</a>',
			"/lista": { body: "<p>página 0</p>", type: TYPES.html },
			"/lista?p=1": { body: "<p>página 1</p>", type: TYPES.html },
			"/lista?p=2": { body: page2, type: TYPES.html },
		});
		const preview = await startSite(createSite("<p>página 2</p>"));
		const current = await startSite(createSite("<p>página 2, mudada</p>"));
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.deepEqual(paths(report.differencesFound), ["/lista?p=2"]);
		assert.deepEqual(paths(report.matches), ["/", "/lista", "/lista?p=1"]);
		assert.equal(report.exitCode, 1);

		const cli = await runCli([preview.url, current.url]);
		assert.equal(cli.code, 1, cli.output + cli.errors);
		assert.match(cli.output, /DIFERENTES \(1\)\n {2}\/lista\?p=2\n/);
	});
});

describe("texto que faria a leitura dos links travar", () => {
	const SIZE = 1_900_000; // Below the 2 MiB text limit
	const fill = (chunk) => chunk.repeat(Math.ceil(SIZE / chunk.length));
	const cases = {
		"url( repetido": ["css", fill("url(")],
		'url(" repetido': ["css", fill('url("')],
		"url( com espaço repetido": ["css", fill("url( ")],
		"url(a repetido": ["css", fill("url(a")],
		"url( seguido de 1,9 MB de espaços": ["css", `url(${" ".repeat(SIZE)}`],
		'@import " repetido': ["css", fill('@import "')],
		"@import seguido de espaços, repetido": ["css", fill("@import    ")],
		"<base repetido, sem fechar": ["html", fill("<base ")],
		"<base repetido e fechado, sem href": ["html", fill("<base x>")],
		"href= repetido": ["html", fill(" href=")],
		'href=" repetido': ["html", fill(' href="')],
		"src com espaços, repetido": ["html", fill(" src   ")],
	};
	for (const [name, [type, text]] of Object.entries(cases)) {
		test(`extrairLinks lê ${name} em menos de 2 s`, () => {
			const start = performance.now();
			extractLinks(text, type, new URL("https://exemplo.com/css/site.css"));
			const elapsed = performance.now() - start;
			assert.ok(elapsed < 2000, `levou ${Math.round(elapsed)} ms`);
		});
	}

	test("a leitura de uma vez só acha os mesmos endereços", () => {
		const em = (text, type = "css") =>
			extractLinks(text, type, new URL("https://exemplo.com/css/site.css"))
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
			["/css/y.html", "/x/"],
		);
	});

	test("CSS grande só com url( é conferido dentro do tempo limite", async () => {
		const createSite = () => {
			const site = baseSite();
			site["/css/site.css"] =
				`${fill("url(")}\n.topo{background:url(../img/fundo.png)}\n`;
			return site;
		};
		const preview = await startSite(createSite());
		const current = await startSite(createSite());
		const start = performance.now();
		const report = await compare({
			preview: preview.url,
			current: current.url,
			timeoutMs: 5000,
			...FAST,
		});
		const elapsed = performance.now() - start;
		assert.ok(elapsed < 5000, `levou ${Math.round(elapsed)} ms`);
		assert.equal(report.exitCode, 0);
		assert.ok(paths(report.matches).includes("/img/fundo.png"));
	});
});

describe("opções da linha de comando", () => {
	const withRedirect = () => {
		const site = baseSite();
		site["/contato"] = { body: site["/contato.html"], type: TYPES.html };
		site["/contato.html"] = { status: 307, destination: "/contato" };
		return site;
	};

	test("--strict faz o redirecionamento diferente contar", async () => {
		const preview = await startSite(withRedirect());
		const current = await startSite(baseSite());
		const loose = await invoke([preview.url, current.url, "--json"]);
		assert.equal(loose.code, 0, loose.errors);
		assert.equal(JSON.parse(loose.output).summary.differencesFound, 0);

		const strict = await invoke([
			preview.url,
			current.url,
			"--json",
			"--strict",
		]);
		assert.equal(strict.code, 1, strict.errors);
		assert.deepEqual(paths(JSON.parse(strict.output).differencesFound), [
			"/contato.html",
		]);
	});

	test("--no-crawl não segue os links", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const crawling = await invoke([preview.url, current.url, "--json"]);
		assert.equal(JSON.parse(crawling.output).summary.total, 9);

		const without = await invoke([
			preview.url,
			current.url,
			"--json",
			"--no-crawl",
		]);
		assert.equal(without.code, 0, without.errors);
		assert.deepEqual(paths(JSON.parse(without.output).matches), ["/"]);
		assert.deepEqual(
			new Set(preview.requests.slice(-2)),
			new Set(["/", "/__compare-sites-endereco-que-nao-existe"]),
		);
	});

	test("--timeout é em segundos: resposta de 400 ms cabe em 2", async () => {
		const slow = () => ({
			...baseSite(),
			"/js/app.js": { body: "console.log('oi');\n", delayMs: 400 },
		});
		const preview = await startSite(slow());
		const current = await startSite(slow());
		const cli = await invoke([preview.url, current.url, "--timeout", "2"]);
		assert.equal(cli.code, 0, cli.output + cli.errors);
		assert.match(cli.output, /Resultado: TUDO IGUAL/);
	});

	test("--timeout corta a requisição que passa do tempo, e aceita fração", async () => {
		const preview = await startSite({
			...baseSite(),
			"/js/app.js": { neverResponds: true },
		});
		const current = await startSite(baseSite());
		const start = performance.now();
		const cli = await invoke([preview.url, current.url, "--timeout", "0.3"]);
		const elapsed = performance.now() - start;
		assert.equal(cli.code, 2, cli.output + cli.errors);
		assert.match(cli.output, /prévia: tempo esgotado \(0\.3 s\)/);
		assert.match(cli.output, /Resultado: CONFERÊNCIA INCOMPLETA/);
		assert.ok(
			elapsed >= 600,
			`duas tentativas de 0,3 s; levou ${Math.round(elapsed)} ms`,
		);
		assert.ok(elapsed < 10_000, `levou ${Math.round(elapsed)} ms`);
	});

	test("--timeout muito pequeno vira 1 ms; zero e texto dão mensagem clara", async () => {
		const preview = await startSite({ "/": { neverResponds: true } });
		const current = await startSite({ "/": "<p>oi</p>" });
		const minimum = await invoke([
			preview.url,
			current.url,
			"--timeout",
			"0.0001",
		]);
		assert.equal(minimum.code, 2);
		assert.match(minimum.output, /tempo esgotado \(0\.001 s\)/);

		for (const value of ["0", "-1", "dez"]) {
			const cli = await invoke([
				preview.url,
				current.url,
				`--timeout=${value}`,
			]);
			assert.equal(cli.code, 2);
			assert.ok(
				cli.errors.startsWith(
					`Erro: Valor inválido para --timeout: "${value}".`,
				),
				cli.errors,
			);
		}
		const direct = await compare({
			preview: current.url,
			current: current.url,
			timeoutMs: 1500.5,
		});
		assert.equal(direct.exitCode, 0);
	});

	test("--max-files limita e deixa incompleto", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const cli = await invoke([
			preview.url,
			current.url,
			"--json",
			"--max-files",
			"4",
		]);
		assert.equal(cli.code, 2, cli.errors);
		const report = JSON.parse(cli.output);
		assert.equal(report.summary.total, 4);
		assert.equal(report.summary.unchecked, 4);
		assert.match(report.warnings.at(-1), /teto de 4 arquivos/);

		const fractional = await invoke([
			preview.url,
			current.url,
			"--max-files",
			"2.5",
		]);
		assert.equal(fractional.code, 2);
		assert.match(
			fractional.errors,
			/^Erro: O teto de arquivos precisa ser um número inteiro/,
		);
	});

	test("--concurrency limita as requisições simultâneas em cada site", async () => {
		const large = () => {
			const site = { "/": "" };
			for (let i = 0; i < 30; i++) {
				site[`/p${i}.html`] = `<p>${i}</p>`;
				site["/"] += `<a href="/p${i}.html">${i}</a>`;
			}
			return site;
		};
		for (const [n, args] of [
			[2, ["--concurrency", "2"]],
			[6, ["--concurrency", "6"]],
			[4, []], // Default
		]) {
			const preview = await startSite(large(), { delayMs: 15 });
			const current = await startSite(large(), { delayMs: 15 });
			const cli = await invoke([preview.url, current.url, ...args]);
			assert.equal(cli.code, 0, cli.output + cli.errors);
			assert.equal(preview.peakConcurrency, n, `prévia com ${n}`);
			assert.equal(current.peakConcurrency, n, `atual com ${n}`);
		}
	});

	test("--list aceita um endereço http", async () => {
		const preview = await startSite({ ...baseSite(), "/solto.txt": "a\n" });
		const current = await startSite({ ...baseSite(), "/solto.txt": "b\n" });
		const ci = await startSite({
			"/publicados.txt": "index.html\nsolto.txt\n",
			"/publicados.json": {
				body: JSON.stringify({ files: [{ name: "solto.txt" }] }),
				type: "application/json",
			},
		});
		for (const file of ["publicados.txt", "publicados.json"]) {
			const cli = await invoke([
				preview.url,
				current.url,
				"--json",
				"--list",
				`${ci.url}/${file}`,
			]);
			assert.equal(cli.code, 1, cli.errors);
			const report = JSON.parse(cli.output);
			assert.deepEqual(paths(report.differencesFound), ["/solto.txt"]);
			assert.equal(report.differencesFound[0].source, "list");
		}
		assert.deepEqual(ci.requests, ["/publicados.txt", "/publicados.json"]);
	});

	test("--list por endereço: 404, fora do ar e lenta demais dão erro claro, saída 2", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const ci = await startSite({ "/lenta.txt": { neverResponds: true } });

		const gone = await invoke([
			preview.url,
			current.url,
			"--list",
			`${ci.url}/nao-tem.txt`,
		]);
		assert.equal(gone.code, 2);
		assert.match(
			gone.errors,
			/^Erro: Não consegui baixar a lista \(404\): http/,
		);
		assert.equal(gone.output, "");

		const offline = await invoke([
			preview.url,
			current.url,
			"--list",
			"http://127.0.0.1:9/l.txt",
		]);
		assert.equal(offline.code, 2);
		assert.match(offline.errors, /^Erro: Não consegui baixar a lista \(/);

		const slowSite = await invoke([
			preview.url,
			current.url,
			"--timeout",
			"0.2",
			"--list",
			`${ci.url}/lenta.txt`,
		]);
		assert.equal(slowSite.code, 2);
		assert.match(
			slowSite.errors,
			/^Erro: Não consegui baixar a lista \(tempo esgotado \(0\.2 s\)\)/,
		);
	});

	test("--list por endereço tem teto de tamanho", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const ci = await startSite({
			"/enorme.txt": "arquivo-de-enchimento.txt\n".repeat(420_000), // quase 11 MB
		});
		const cli = await invoke([
			preview.url,
			current.url,
			"--list",
			`${ci.url}/enorme.txt`,
		]);
		assert.equal(cli.code, 2);
		assert.match(cli.errors, /^Erro: A lista passa de 10 MB: http/);
		assert.deepEqual(preview.requests, [], "não chega a conferir o site");
	});
});

describe("cuidados com o que vem de fora", () => {
	test("primeira linha diferente sai entre crases, sem caractere de controle", async () => {
		const preview = await startSite({
			"/": "<img src=x onerror=alert(1)> @time [x](http://e.x) \u001b[31mvermelho\u001b[0m\r‮fim ``` `\n",
		});
		const current = await startSite({ "/": "<p>simples</p>\n" });
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		const text = formatText(report);
		assert.ok(
			text.includes(
				"        prévia: ```` <img src=x onerror=alert(1)> @time [x](http://e.x) \\u{1b}[31mvermelho\\u{1b}[0m\\u{d}\\u{202e}fim ``` ` ````\n",
			),
			text,
		);
		assert.ok(text.includes("        atual:  `<p>simples</p>`\n"), text);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: The assertion checks for control characters.
		assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/);
		assert.ok(
			report.differencesFound[0].firstDifference.preview.includes("\u001b[31m"),
		);
	});

	test("usuário e senha do endereço não aparecem no relatório e viram Authorization", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite());
		const withPassword = (site) =>
			site.url.replace("http://", "http://ana:s3nh%40secreta@");
		const cli = await invoke([withPassword(preview), withPassword(current)]);
		assert.equal(cli.code, 0, cli.output + cli.errors);
		assert.doesNotMatch(cli.output + cli.errors, /s3nh|secreta|ana:/);
		assert.match(cli.output, new RegExp(`prévia: ${preview.url}/\\n`));
		const expected = `Basic ${Buffer.from("ana:s3nh@secreta").toString("base64")}`;
		assert.deepEqual([...preview.authorizations], [expected]);
		assert.deepEqual([...current.authorizations], [expected]);

		const json = await invoke([withPassword(preview), current.url, "--json"]);
		assert.doesNotMatch(json.output, /s3nh|secreta|ana/);
		assert.deepEqual(
			[...current.authorizations],
			[expected],
			"o outro lado não recebe a senha",
		);
	});

	test("senha não vaza em mensagem de erro", async () => {
		const current = await startSite(baseSite());
		const invalid = await invoke(["ftp://ana:s3nha@exemplo.com", current.url]);
		assert.equal(invalid.code, 2);
		assert.match(invalid.errors, /ftp:\/\/\*\*\*@exemplo\.com/);
		assert.doesNotMatch(invalid.errors, /s3nha/);

		const list = await invoke([
			current.url,
			current.url,
			"--list",
			`${current.url.replace("http://", "http://ana:s3nha@")}/nao-tem.txt`,
		]);
		assert.equal(list.code, 2);
		assert.doesNotMatch(list.errors, /s3nha/);
		assert.match(list.errors, /\(404\): http:\/\/\*\*\*@127\.0\.0\.1/);
		assert.equal(
			redactCredentials("https://u:p@a.b/c@d"),
			"https://***@a.b/c@d",
		);
		assert.equal(redactCredentials("https://a.b/c@d"), "https://a.b/c@d");
	});

	test("redirecionamento com usuário e senha no destino não vaza nem quebra", async () => {
		const createSite = (port) => ({
			"/": '<a href="/vai">v</a>',
			"/vai": {
				status: 302,
				destination: `http://u:segredo@127.0.0.1:${port}/chegou`,
			},
			"/chegou": { body: "<p>chegou</p>", type: TYPES.html },
		});
		const preview = await startSite({});
		const current = await startSite({});
		preview.files = createSite(new URL(preview.url).port);
		current.files = createSite(new URL(current.url).port);
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 0, JSON.stringify(report.errors));
		assert.doesNotMatch(JSON.stringify(report), /segredo/);
	});

	test("lista: '..' que sai do site é recusado; o que fica dentro é resolvido", async () => {
		assert.deepEqual(readList("a/../b.txt\n./c/./d.txt\na/b/../../e.txt\n"), [
			"/b.txt",
			"/c/d.txt",
			"/e.txt",
		]);
		for (const bad of [
			"../fora.txt",
			"a/../../fora.txt",
			"%2e%2e/fora.txt",
			"..\\fora.txt",
			"/..",
		]) {
			assert.throws(
				() => readList(`ok.txt\n${bad}\n`),
				/sai do site com "\.\."/,
				bad,
			);
		}

		const directory = await mkdtemp(join(tmpdir(), "compare-sites-"));
		try {
			const site = await startSite({
				"/v2/": "<p>início</p>",
				"/segredo.txt": "fora da base",
			});
			const listFile = join(directory, "lista.txt");
			await writeFile(listFile, "../segredo.txt\n");
			const cli = await invoke([
				`${site.url}/v2`,
				`${site.url}/v2`,
				"--list",
				listFile,
			]);
			assert.equal(cli.code, 2);
			assert.match(cli.errors, /^Erro: Caminho da lista sai do site/);
			assert.deepEqual(site.requests, []);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("outros casos", () => {
	test("página de erro com conteúdo diferente gera aviso; no modo estrito é diferença", async () => {
		const preview = await startSite(baseSite());
		const current = await startSite(baseSite(), {
			errorPage: "<h1>Página não encontrada</h1><a href='/'>Início</a>",
		});
		const common = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(common.exitCode, 0);
		assert.equal(common.missingUrl.sameContent, false);
		assert.equal(common.warnings.length, 1);
		assert.match(common.warnings[0], /página de erro .* conteúdo diferente/);

		const strict = await compare({
			preview: preview.url,
			current: current.url,
			strict: true,
			...FAST,
		});
		assert.equal(strict.result, "different");
		assert.equal(strict.exitCode, 1);

		const matches = await compare({
			preview: preview.url,
			current: preview.url,
			strict: true,
			...FAST,
		});
		assert.equal(matches.missingUrl.sameContent, true);
		assert.equal(matches.exitCode, 0);
	});

	test("arquivo minificado: o trecho mostrado contém a diferença", async () => {
		const line = (color) =>
			`${"a{b:c}".repeat(100)}x{cor:${color}}${"d{e:f}".repeat(100)}\n`;
		const preview = await startSite({
			"/": "<p>oi</p>",
			"/m.css": line("azul"),
		});
		const current = await startSite({
			"/": "<p>oi</p>",
			"/m.css": line("verde"),
		});
		const report = await compare({
			preview: preview.url,
			current: current.url,
			list: ["/m.css"],
			...FAST,
		});
		const d = report.differencesFound[0].firstDifference;
		assert.equal(d.line, 1);
		assert.equal(d.column, 607);
		assert.notEqual(d.preview, d.current);
		assert.match(d.preview, /^….*x\{cor:azul\}.*…$/);
		assert.match(d.current, /^….*x\{cor:verde\}.*…$/);
		assert.match(formatText(report), /linha 1, coluna 607:/);
	});

	test("CRLF contra LF: o \\r aparece no relatório", async () => {
		const preview = await startSite({ "/": "<p>um</p>\r\n<p>dois</p>\r\n" });
		const current = await startSite({ "/": "<p>um</p>\n<p>dois</p>\n" });
		const text = formatText(
			await compare({ preview: preview.url, current: current.url, ...FAST }),
		);
		assert.ok(text.includes("        prévia: `<p>um</p>\\u{d}`\n"), text);
		assert.ok(text.includes("        atual:  `<p>um</p>`\n"), text);
	});

	test("redirecionamento para o mesmo endereço absoluto, nos dois lados, é igual", async () => {
		const current = await startSite({
			"/": '<a href="/antigo">x</a>',
			"/novo": { body: "<p>novo</p>", type: TYPES.html },
		});
		current.files["/antigo"] = { destination: `${current.url}/novo` };
		const preview = await startSite({
			"/": '<a href="/antigo">x</a>',
			"/novo": { body: "<p>novo</p>", type: TYPES.html },
			"/antigo": { destination: `${current.url}/novo` },
		});
		const report = await compare({
			preview: preview.url,
			current: current.url,
			strict: true,
			...FAST,
		});
		assert.equal(report.exitCode, 0, JSON.stringify(report, null, 1));
		assert.deepEqual(paths(report.matches), ["/", "/antigo"]);
		assert.equal(
			report.matches[1].preview.sha256,
			report.matches[1].current.sha256,
		);
		assert.deepEqual(report.matches[1].preview.redirects, ["/novo"]);
		assert.ok(preview.requests.includes("/novo"));
	});

	test("extrairLinks: srcset com vírgula no endereço, entidades e xlink:href", () => {
		const em = (html) =>
			extractLinks(html, "html", new URL("https://exemplo.com/dir/p.html"))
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
		const preview = await startSite(baseSite());
		const current = await startSite({
			...baseSite(),
			"/robots.txt": "User-agent: *\n",
			"/favicon.ico": PNG,
		});
		const report = await compare({
			preview: preview.url,
			current: current.url,
			...FAST,
		});
		assert.equal(report.exitCode, 1);
		assert.deepEqual(paths(report.missingInPreview), [
			"/favicon.ico",
			"/robots.txt",
		]);
		assert.deepEqual(report.missingInBoth, []);
		assert.equal(report.summary.total, 11);

		const noCrawl = await compare({
			preview: preview.url,
			current: current.url,
			crawl: false,
			...FAST,
		});
		assert.equal(noCrawl.summary.total, 1);
	});

	test("--timeout grande demais é erro de uso, não tempo esgotado", async () => {
		const site = await startSite({ "/": "<p>oi</p>" });
		const cli = await invoke([site.url, site.url, "--timeout", "3000000"]);
		assert.equal(cli.code, 2);
		assert.ok(
			cli.errors.startsWith(
				"Erro: --timeout não pode passar de 2147483 segundos.",
			),
			cli.errors,
		);
		await assert.rejects(
			compare({ preview: site.url, current: site.url, timeoutMs: 3e9 }),
			/não pode passar de 2147483 segundos/,
		);
		const atLimit = await invoke([site.url, site.url, "--timeout", "2147483"]);
		assert.equal(atLimit.code, 0, atLimit.errors);
	});

	test("--save-json em pasta que não existe: o relatório sai mesmo assim, saída 2", async () => {
		const site = await startSite({ "/": "<p>oi</p>" });
		const cli = await invoke([
			site.url,
			site.url,
			"--save-json",
			join(tmpdir(), "compare-sites-nao-existe", "x", "r.json"),
		]);
		assert.equal(cli.code, 2);
		assert.match(cli.output, /Resultado: TUDO IGUAL/);
		assert.match(cli.errors, /^Erro: não consegui gravar o JSON em /);
		assert.doesNotMatch(cli.errors, /Erro inesperado|\n\s+at /);
	});

	test("lerLista aceita os outros nomes de campo do JSON", () => {
		const expected = ["/a.html", "/b.css"];
		for (const list of ["arquivos", "files", "publicados", "assets"]) {
			for (const field of [
				"caminho",
				"path",
				"arquivo",
				"file",
				"nome",
				"name",
			]) {
				assert.deepEqual(
					readList(
						JSON.stringify({
							[list]: [{ [field]: "a.html" }, { [field]: "b.css" }],
						}),
					),
					expected,
					`${list} / ${field}`,
				);
			}
		}
	});

	test("-h é o mesmo que --help", async () => {
		const cli = await invoke(["-h"]);
		assert.equal(cli.code, 0);
		assert.match(cli.output, /^Uso: node scripts\/compare-sites\.mjs/);
		assert.match(cli.output, /--help, -h/);
	});
});
