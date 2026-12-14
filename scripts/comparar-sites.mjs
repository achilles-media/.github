#!/usr/bin/env node
// Compara dois endereços do mesmo site, arquivo por arquivo.
//
//   node scripts/comparar-sites.mjs <prévia> <site atual> [--lista arquivos.txt]
//
// Descobre os arquivos publicados (pela lista gerada pelo CI, quando passada, e
// rastreando os links internos a partir da página inicial dos dois lados), busca
// cada um nos dois endereços e compara a resposta e o conteúdo (SHA-256).
// Só usa o que já vem no Node (20 ou mais novo). Nenhuma dependência.
//
// Código de saída: 0 tudo igual; 1 há diferença ou arquivo faltando;
// 2 erro de uso ou conferência incompleta (algum arquivo não pôde ser buscado,
// um servidor respondeu com erro, ou parte do site ficou sem conferir).

import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const PADROES = Object.freeze({
	concorrencia: 4,
	tempoLimiteMs: 60_000,
	tentativas: 2,
	esperaEntreTentativasMs: 500,
	maxArquivos: 5000,
	maxRedirecionamentos: 10,
});

const AGENTE = "comparar-sites/1 (Achilles Media; conferencia de publicacao)";
const LIMITE_TEXTO_GUARDADO = 2 * 1024 * 1024;
const LIMITE_LISTA = 10 * 1024 * 1024;
const CHAVE_INEXISTENTE = "/__comparar-sites-endereco-que-nao-existe";
// Arquivos que navegador e buscador pedem sozinhos, sem link em página nenhuma.
const CHAVES_SEM_LINK = ["/robots.txt", "/sitemap.xml", "/favicon.ico"];
// Acima disto o setTimeout do Node estoura (32 bits) e dispara em 1 ms.
const TEMPO_LIMITE_MAXIMO_MS = 2 ** 31 - 1;
const LARGURA_DO_TRECHO = 160;
const STATUS_REDIRECIONA = new Set([301, 302, 303, 307, 308]);
const STATUS_TENTA_DE_NOVO = new Set([429, 500, 502, 503, 504]);

const AJUDA = `Uso: node scripts/comparar-sites.mjs <prévia> <site atual> [opções]

Compara os dois endereços arquivo por arquivo e mostra o que é igual,
o que difere e o que falta em cada lado.

Opções:
  --lista <arquivo>        lista de arquivos publicados gerada pelo CI (um caminho
                           por linha, ou JSON). Pode ser um endereço http(s).
                           Soma-se ao rastreio dos links.
  --sem-rastreio           confere só a lista (e a página inicial), sem seguir links
  --json                   imprime o resultado em JSON no lugar do texto
  --salvar-json <arquivo>  além do texto, grava o resultado em JSON nesse arquivo
  --estrito                redirecionamento ou tipo de conteúdo diferente também
                           conta como diferença (por padrão é só uma observação)
  --concorrencia <n>       requisições simultâneas em cada site (padrão ${PADROES.concorrencia})
  --tempo-limite <seg>     tempo máximo por requisição, em segundos; aceita fração,
                           como 0.5 (padrão ${PADROES.tempoLimiteMs / 1000})
  --max-arquivos <n>       teto de arquivos conferidos (padrão ${PADROES.maxArquivos})
  --ajuda, -h              mostra esta ajuda

Código de saída: 0 tudo igual; 1 há diferença ou arquivo faltando;
2 erro de uso ou conferência incompleta (erro de rede ou do servidor, tempo
esgotado, teto atingido, página grande demais para rastrear, página inicial
ou lista inteira ausente nos dois lados).`;

export class ErroDeUso extends Error {}

// ---------------------------------------------------------------- endereços

function decodificar(trecho) {
	try {
		return decodeURIComponent(trecho);
	} catch {
		return trecho;
	}
}

/** Deixa o caminho numa forma única, para o mesmo arquivo não ser conferido duas vezes. */
export function normalizarCaminho(caminho) {
	return caminho
		.split("/")
		.map((trecho) => encodeURIComponent(decodificar(trecho)))
		.join("/");
}

/** Esconde usuário e senha de um endereço, para mensagem de erro e relatório. */
export function mascararCredenciais(endereco) {
	return String(endereco).replace(/\/\/[^/?#@]*@/, "//***@");
}

// Usuário e senha escritos no endereço (https://usuario:senha@site) saem da URL e
// viram cabeçalho Authorization, guardado aqui por base. Assim não aparecem no
// relatório nem em mensagem de erro.
const AUTORIZACAO = new WeakMap();

/** Tira usuário e senha da URL (altera a URL) e devolve o cabeçalho Authorization, ou null. */
function separarCredenciais(url) {
	if (url.username === "" && url.password === "") return null;
	const par = `${decodificar(url.username)}:${decodificar(url.password)}`;
	url.username = "";
	url.password = "";
	return `Basic ${Buffer.from(par, "utf8").toString("base64")}`;
}

/**
 * Valida o endereço recebido e devolve a base (sempre terminada em barra, sem
 * usuário e senha).
 */
export function prepararBase(endereco, nome) {
	let url;
	try {
		url = new URL(endereco);
	} catch {
		throw new ErroDeUso(
			`Endereço inválido para ${nome}: "${mascararCredenciais(endereco)}". Use o endereço completo, com https://`,
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ErroDeUso(
			`Endereço inválido para ${nome}: "${mascararCredenciais(endereco)}". Só http e https.`,
		);
	}
	const autorizacao = separarCredenciais(url);
	if (autorizacao) AUTORIZACAO.set(url, autorizacao);
	url.hash = "";
	url.search = "";
	if (!url.pathname.endsWith("/")) url.pathname += "/";
	return url;
}

/**
 * Caminho relativo à base, com a query string ("/css/site.css?v=3"), ou null se
 * a URL for de fora do site. A query fica porque /lista?p=1 e /lista?p=2 são
 * respostas diferentes.
 */
export function chaveDe(url, bases) {
	for (const base of bases) {
		if (url.origin !== base.origin) continue;
		if (url.pathname === base.pathname.slice(0, -1)) return `/${url.search}`;
		if (!url.pathname.startsWith(base.pathname)) continue;
		return (
			normalizarCaminho(url.pathname.slice(base.pathname.length - 1)) +
			url.search
		);
	}
	return null;
}

function urlDe(base, chave) {
	return new URL(base.origin + base.pathname.slice(0, -1) + chave);
}

// ------------------------------------------------------- lista e links

function caminhoDeItem(item) {
	if (typeof item === "string") return item;
	if (item && typeof item === "object") {
		for (const campo of [
			"caminho",
			"path",
			"arquivo",
			"file",
			"nome",
			"name",
		]) {
			if (typeof item[campo] === "string") return item[campo];
		}
	}
	return null;
}

/**
 * Lê a lista de arquivos publicados. Aceita texto (um caminho por linha; linhas
 * vazias e começadas por # são ignoradas) ou JSON (lista de caminhos, lista de
 * objetos com "caminho"/"path", ou objeto com a lista em "arquivos"/"files").
 */
export function lerLista(texto) {
	let itens = null;
	const limpo = texto.replace(/^﻿/, "").trim();
	if (limpo.startsWith("[") || limpo.startsWith("{")) {
		let dados;
		try {
			dados = JSON.parse(limpo);
		} catch (erro) {
			throw new ErroDeUso(
				`A lista parece JSON mas não pôde ser lida: ${erro.message}`,
			);
		}
		if (!Array.isArray(dados)) {
			const campo = ["arquivos", "files", "publicados", "assets"].find((c) =>
				Array.isArray(dados[c]),
			);
			if (!campo)
				throw new ErroDeUso(
					'A lista em JSON precisa ser uma lista ou ter o campo "arquivos".',
				);
			dados = dados[campo];
		}
		itens = dados.map((item) => {
			const caminho = caminhoDeItem(item);
			if (caminho === null)
				throw new ErroDeUso(
					`Item da lista sem caminho: ${JSON.stringify(item)}`,
				);
			return caminho;
		});
	} else {
		itens = limpo
			.split(/\r?\n/)
			.filter((linha) => linha.trim() !== "" && !linha.trim().startsWith("#"));
	}
	const chaves = new Set();
	for (const item of itens) {
		const caminho = item
			.trim()
			.replaceAll("\\", "/")
			.replace(/^(\.?\/)+/, "");
		if (caminho !== "") chaves.add(semPontos(normalizarCaminho(`/${caminho}`)));
	}
	return [...chaves];
}

/**
 * Resolve "." e ".." de um caminho da lista. Recusa o que sairia da base
 * ("../outro-site/x"), porque seria conferido fora do endereço informado.
 */
function semPontos(chave) {
	const trechos = [];
	for (const trecho of chave.split("/").slice(1)) {
		if (trecho === ".") continue;
		if (trecho === "..") {
			if (trechos.length === 0)
				throw new ErroDeUso(
					`Caminho da lista sai do site com "..": ${JSON.stringify(decodificar(chave))}`,
				);
			trechos.pop();
			continue;
		}
		trechos.push(trecho);
	}
	return `/${trechos.join("/")}`;
}

const RE_ATRIBUTO =
	/[\s"'](href|xlink:href|src|poster|data-src|srcset|data-srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const RE_HREF = /[\s"']href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const RE_ESPACO = /\s/;
const RE_FIM_DE_URL_SEM_ASPAS = /[\s'"()]/;

// As três funções abaixo leem o texto uma vez só, do começo ao fim. Com regex
// única, um CSS de 200 KB só com "url(" levava 10 s (cada começo relia o resto do
// arquivo) e prendia o processo, sem o tempo limite conseguir interromper.

/**
 * Devolve uma função que acha `marca` a partir de uma posição. As posições
 * pedidas só crescem, então nenhum trecho do texto é varrido duas vezes.
 */
function buscador(texto, marca) {
	let achado = -2;
	return (de) => {
		if (achado !== -1 && achado < de) achado = texto.indexOf(marca, de);
		return achado;
	};
}

function pularEspacos(texto, de) {
	let i = de;
	while (i < texto.length && RE_ESPACO.test(texto[i])) i++;
	return i;
}

/** Junta em `brutos` o conteúdo de cada url(...) do texto. */
function juntarUrlsDoCss(texto, brutos) {
	const proxima = { '"': buscador(texto, '"'), "'": buscador(texto, "'") };
	const comeco = /url\(/gi;
	while (comeco.exec(texto)) {
		let i = pularEspacos(texto, comeco.lastIndex);
		let de;
		let ate;
		const aspas = texto[i];
		if (aspas === '"' || aspas === "'") {
			de = i + 1;
			ate = proxima[aspas](de);
			if (ate === -1) continue;
			i = ate + 1;
		} else {
			// Sem aspas, a URL vai até o primeiro espaço, aspas ou parêntese.
			de = i;
			while (i < texto.length && !RE_FIM_DE_URL_SEM_ASPAS.test(texto[i])) i++;
			ate = i;
			if (ate === de) continue;
		}
		i = pularEspacos(texto, i);
		if (texto[i] !== ")") continue;
		brutos.push(texto.slice(de, ate));
		comeco.lastIndex = i + 1;
	}
}

/** Junta em `brutos` o endereço de cada @import "..." (o @import url(...) já vem pelo url). */
function juntarImportsDoCss(texto, brutos) {
	const proxima = { '"': buscador(texto, '"'), "'": buscador(texto, "'") };
	const comeco = /@import\s+(["'])/gi;
	for (let achado = comeco.exec(texto); achado; achado = comeco.exec(texto)) {
		const ate = proxima[achado[1]](comeco.lastIndex);
		if (ate === -1) continue;
		brutos.push(texto.slice(comeco.lastIndex, ate));
		comeco.lastIndex = ate + 1;
	}
}

/** O href do primeiro <base> que tiver href, ou null. */
function hrefDoBase(texto) {
	const fimDaMarca = buscador(texto, ">");
	const comeco = /<base(?=\s)/gi;
	while (comeco.exec(texto)) {
		const fim = fimDaMarca(comeco.lastIndex);
		const marca = texto.slice(
			comeco.lastIndex,
			fim === -1 ? texto.length : fim,
		);
		const achado = RE_HREF.exec(marca);
		if (achado) return achado[1] ?? achado[2] ?? achado[3];
		if (fim === -1) return null;
		comeco.lastIndex = fim + 1;
	}
	return null;
}

const ENTIDADES = Object.freeze({
	amp: "&",
	quot: '"',
	apos: "'",
	lt: "<",
	gt: ">",
});

/** Troca as entidades HTML que aparecem em endereço (&amp; &quot; &#39; &#x2F;) pelo caractere. */
function semEntidades(valor) {
	return valor.replace(
		/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|quot|apos|lt|gt));/gi,
		(inteiro, decimal, hexa, nome) => {
			if (nome) return ENTIDADES[nome.toLowerCase()];
			const codigo = decimal
				? Number.parseInt(decimal, 10)
				: Number.parseInt(hexa, 16);
			return codigo > 0 && codigo <= 0x10ffff
				? String.fromCodePoint(codigo)
				: inteiro;
		},
	);
}

/**
 * Endereços de um srcset. Cada candidato é "endereço [descritor]", separado por
 * vírgula; a vírgula de dentro do endereço (/img/w_100,h_50/a.png) não separa.
 */
function enderecosDoSrcset(valor) {
	const enderecos = [];
	let i = 0;
	while (i < valor.length) {
		while (i < valor.length && (valor[i] === "," || RE_ESPACO.test(valor[i])))
			i++;
		const de = i;
		while (i < valor.length && !RE_ESPACO.test(valor[i])) i++;
		let endereco = valor.slice(de, i);
		if (endereco.endsWith(",")) {
			// Sem descritor: a vírgula do fim é o separador.
			endereco = endereco.replace(/,+$/, "");
		} else {
			// Pula o descritor ("2x", "480w") até a próxima vírgula.
			const virgula = valor.indexOf(",", i);
			i = virgula === -1 ? valor.length : virgula + 1;
		}
		if (endereco !== "") enderecos.push(endereco);
	}
	return enderecos;
}

/**
 * Tira de um HTML ou CSS os endereços citados (links, imagens, scripts, estilos,
 * fontes). Devolve URLs absolutas http(s), sem repetição. `tipo` é "html" ou "css".
 */
export function extrairLinks(texto, tipo, enderecoDaPagina) {
	let base = enderecoDaPagina;
	const brutos = [];
	if (tipo === "html") {
		const hrefBase = hrefDoBase(texto);
		if (hrefBase !== null) {
			try {
				base = new URL(semEntidades(hrefBase), enderecoDaPagina);
			} catch {
				// <base> inválido: segue com o endereço da própria página.
			}
		}
		for (const achado of texto.matchAll(RE_ATRIBUTO)) {
			const valor = semEntidades(achado[2] ?? achado[3] ?? achado[4] ?? "");
			if (achado[1].toLowerCase().endsWith("srcset")) {
				brutos.push(...enderecosDoSrcset(valor));
			} else {
				brutos.push(valor);
			}
		}
	}
	// No HTML, o url(...) de um style="" vem com entidades (url(&quot;f.png&quot;)).
	const doCss = [];
	juntarUrlsDoCss(tipo === "html" ? semEntidades(texto) : texto, doCss);
	juntarImportsDoCss(texto, doCss);
	brutos.push(...doCss);

	const urls = new Set();
	for (const bruto of brutos) {
		const valor = (bruto ?? "").trim();
		if (valor === "" || valor.startsWith("#")) continue;
		let url;
		try {
			url = new URL(valor, base);
		} catch {
			continue;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") continue;
		url.hash = "";
		urls.add(url.href);
	}
	return [...urls];
}

// ------------------------------------------------------------------ busca

function tipoDeConteudo(cabecalho) {
	return (cabecalho ?? "").toLowerCase().replaceAll(/\s+/g, "");
}

function ehTexto(tipo) {
	return /^text\/|javascript|json|xml|svg/.test(tipo);
}

function mensagemDeErro(erro, tempoLimiteMs) {
	if (erro?.name === "AbortError" || erro?.name === "TimeoutError") {
		return `tempo esgotado (${tempoLimiteMs / 1000} s)`;
	}
	const causa = erro?.cause?.code ?? erro?.cause?.message;
	return causa ? `${erro.message} (${causa})` : String(erro?.message ?? erro);
}

/** Uma requisição, sem seguir redirecionamento, com tempo máximo que inclui baixar o corpo. */
async function requisitarUmaVez(url, op) {
	const controle = new AbortController();
	const relogio = setTimeout(() => controle.abort(), op.tempoLimiteMs);
	try {
		const resposta = await fetch(url, {
			redirect: "manual",
			signal: controle.signal,
			headers: {
				"user-agent": AGENTE,
				accept: "*/*",
				"cache-control": "no-cache",
				...(op.autorizacao && { authorization: op.autorizacao }),
			},
		});
		const tipo = tipoDeConteudo(resposta.headers.get("content-type"));
		const destino = resposta.headers.get("location");
		if (STATUS_REDIRECIONA.has(resposta.status) && destino) {
			await resposta.body?.cancel();
			return { status: resposta.status, destino };
		}
		const hash = createHash("sha256");
		let bytes = 0;
		let pedacos = ehTexto(tipo) ? [] : null;
		let textoCortado = false;
		if (resposta.body) {
			for await (const pedaco of resposta.body) {
				hash.update(pedaco);
				bytes += pedaco.byteLength;
				if (pedacos) {
					if (bytes > LIMITE_TEXTO_GUARDADO) {
						pedacos = null;
						textoCortado = true;
					} else pedacos.push(pedaco);
				}
			}
		}
		const texto = pedacos ? Buffer.concat(pedacos).toString("utf8") : null;
		return {
			status: resposta.status,
			tipo,
			bytes,
			sha256: hash.digest("hex"),
			texto,
			textoCortado,
		};
	} finally {
		clearTimeout(relogio);
	}
}

async function requisitar(url, op) {
	for (let tentativa = 1; ; tentativa++) {
		const ultima = tentativa >= op.tentativas;
		try {
			const resultado = await requisitarUmaVez(url, op);
			if (ultima || !STATUS_TENTA_DE_NOVO.has(resultado.status))
				return resultado;
		} catch (erro) {
			if (ultima) throw erro;
		}
		await new Promise((ok) =>
			setTimeout(ok, op.esperaEntreTentativasMs * tentativa),
		);
	}
}

/** Busca um caminho num dos lados, seguindo redirecionamentos dentro do próprio site. */
async function buscarLado(base, chave, opcoes, outraBase = base) {
	const op = { ...opcoes, autorizacao: AUTORIZACAO.get(base) };
	let url = urlDe(base, chave);
	const redirecionamentos = [];
	try {
		for (;;) {
			const r = await requisitar(url, op);
			if (r.destino === undefined) {
				return {
					status: r.status,
					tipo: r.tipo,
					bytes: r.bytes,
					sha256: r.sha256,
					redirecionamentos,
					texto: r.texto,
					textoCortado: r.textoCortado,
					urlFinal: url,
				};
			}
			const destino = new URL(r.destino, url);
			destino.username = "";
			destino.password = "";
			// Destino escrito com o domínio do outro lado (regra de redirecionamento
			// com domínio fixo): vale como o mesmo caminho neste lado.
			const chaveDestino = chaveDe(destino, [base, outraBase]);
			if (chaveDestino === null) {
				return {
					status: r.status,
					destinoExterno: destino.href,
					redirecionamentos,
				};
			}
			if (redirecionamentos.length >= op.maxRedirecionamentos) {
				return {
					erro: `redirecionamentos demais (mais de ${op.maxRedirecionamentos})`,
					redirecionamentos,
				};
			}
			redirecionamentos.push(chaveDestino);
			url = urlDe(base, chaveDestino);
		}
	} catch (erro) {
		return { erro: mensagemDeErro(erro, op.tempoLimiteMs), redirecionamentos };
	}
}

// -------------------------------------------------------------- comparação

/**
 * Primeira linha que difere. Em linha comprida (arquivo minificado), o trecho
 * mostrado começa perto da primeira coluna diferente, não do começo da linha.
 */
function primeiraDiferenca(textoPrevia, textoAtual) {
	if (textoPrevia === null || textoAtual === null) return undefined;
	const a = textoPrevia.split("\n");
	const b = textoAtual.split("\n");
	const total = Math.max(a.length, b.length);
	for (let i = 0; i < total; i++) {
		if (a[i] === b[i]) continue;
		const comum = Math.min(a[i]?.length ?? 0, b[i]?.length ?? 0);
		let coluna = 0;
		while (coluna < comum && a[i][coluna] === b[i][coluna]) coluna++;
		const maior = Math.max(a[i]?.length ?? 0, b[i]?.length ?? 0);
		const de = maior > LARGURA_DO_TRECHO ? Math.max(0, coluna - 40) : 0;
		const cortar = (linha) => {
			if (linha === undefined) return null;
			const trecho = linha.slice(de, de + LARGURA_DO_TRECHO);
			return `${de > 0 ? "…" : ""}${trecho}${linha.length > de + LARGURA_DO_TRECHO ? "…" : ""}`;
		};
		return {
			linha: i + 1,
			coluna: coluna + 1,
			previa: cortar(a[i]),
			atual: cortar(b[i]),
		};
	}
	return undefined;
}

function resumoDoLado(lado) {
	const resumo = {};
	for (const campo of [
		"status",
		"tipo",
		"bytes",
		"sha256",
		"destinoExterno",
		"erro",
	]) {
		if (lado[campo] !== undefined) resumo[campo] = lado[campo];
	}
	if (lado.redirecionamentos.length > 0)
		resumo.redirecionamentos = lado.redirecionamentos;
	return resumo;
}

const ausente = (lado) => lado.status === 404 || lado.status === 410;
const respondeu = (lado) => lado.status < 400;
// Erro do servidor (5xx) ou "requisições demais" (429): o lado não mostrou o
// arquivo, então não dá para dizer se é igual, diferente ou se falta.
const falhou = (lado) => lado.status >= 500 || lado.status === 429;

/** Decide em que grupo o arquivo cai. Devolve { situacao, motivos, observacoes, primeiraDiferenca? }. */
export function classificar(previa, atual, { estrito = false } = {}) {
	const motivos = [];
	const observacoes = [];
	if (previa.erro || atual.erro) {
		if (previa.erro) motivos.push(`prévia: ${previa.erro}`);
		if (atual.erro) motivos.push(`atual: ${atual.erro}`);
		return { situacao: "erro", motivos, observacoes };
	}
	if (falhou(previa) || falhou(atual)) {
		for (const [nome, lado] of [
			["prévia", previa],
			["atual", atual],
		]) {
			if (falhou(lado))
				motivos.push(
					`${nome}: respondeu ${lado.status} (${lado.status === 429 ? "requisições demais" : "erro do servidor"})`,
				);
		}
		return { situacao: "erro", motivos, observacoes };
	}
	if (ausente(previa) && ausente(atual))
		return { situacao: "ausenteNosDois", motivos, observacoes };
	if (ausente(previa) && respondeu(atual))
		return { situacao: "faltaNaPrevia", motivos, observacoes };
	if (ausente(atual) && respondeu(previa))
		return { situacao: "faltaNoAtual", motivos, observacoes };
	if (previa.status !== atual.status) {
		motivos.push(
			`resposta diferente (prévia ${previa.status}, atual ${atual.status})`,
		);
		return { situacao: "difere", motivos, observacoes };
	}
	if (!respondeu(previa)) {
		motivos.push(`os dois responderam ${previa.status}`);
		return { situacao: "erro", motivos, observacoes };
	}

	let diferenca;
	if (previa.destinoExterno !== atual.destinoExterno) {
		motivos.push(
			`redireciona para lugares diferentes (prévia ${previa.destinoExterno ?? "não redireciona para fora"}, atual ${atual.destinoExterno ?? "não redireciona para fora"})`,
		);
	} else if (previa.sha256 !== atual.sha256) {
		motivos.push(
			`conteúdo diferente (prévia ${previa.bytes} bytes, atual ${atual.bytes} bytes)`,
		);
		diferenca = primeiraDiferenca(previa.texto ?? null, atual.texto ?? null);
	}

	const secundarias = [];
	if (
		previa.redirecionamentos.join(" ") !== atual.redirecionamentos.join(" ")
	) {
		const descrever = (lado) =>
			lado.redirecionamentos.length > 0
				? `vai para ${lado.redirecionamentos.join(" → ")}`
				: "responde direto";
		secundarias.push(
			`redirecionamento diferente (prévia ${descrever(previa)}, atual ${descrever(atual)})`,
		);
	}
	if (previa.tipo !== atual.tipo) {
		secundarias.push(
			`tipo de conteúdo diferente (prévia ${previa.tipo || "sem tipo"}, atual ${atual.tipo || "sem tipo"})`,
		);
	}
	(estrito ? motivos : observacoes).push(...secundarias);

	const resultado = {
		situacao: motivos.length > 0 ? "difere" : "igual",
		motivos,
		observacoes,
	};
	if (diferenca) resultado.primeiraDiferenca = diferenca;
	return resultado;
}

const GRUPOS = Object.freeze({
	igual: "iguais",
	difere: "diferentes",
	faltaNaPrevia: "faltamNaPrevia",
	faltaNoAtual: "faltamNoAtual",
	ausenteNosDois: "ausentesNosDois",
	erro: "erros",
});

function numeroPositivo(valor, nome) {
	if (!Number.isFinite(valor) || valor <= 0)
		throw new ErroDeUso(`${nome} precisa ser um número maior que zero.`);
	return valor;
}

function inteiroPositivo(valor, nome) {
	if (!Number.isInteger(valor) || valor < 1)
		throw new ErroDeUso(
			`${nome} precisa ser um número inteiro maior que zero.`,
		);
	return valor;
}

/**
 * Compara os dois endereços e devolve o relatório.
 * @param {object} opcoes previa, atual (endereços); lista (caminhos, opcional);
 *   rastrear (padrão true); estrito; concorrencia; tempoLimiteMs; tentativas;
 *   esperaEntreTentativasMs; maxArquivos; maxRedirecionamentos.
 */
export async function comparar(opcoes) {
	const op = {
		...PADROES,
		rastrear: true,
		estrito: false,
		lista: null,
		...opcoes,
	};
	inteiroPositivo(op.concorrencia, "A concorrência");
	numeroPositivo(op.tempoLimiteMs, "O tempo limite");
	if (op.tempoLimiteMs > TEMPO_LIMITE_MAXIMO_MS)
		throw new ErroDeUso(
			`O tempo limite não pode passar de ${Math.floor(TEMPO_LIMITE_MAXIMO_MS / 1000)} segundos.`,
		);
	inteiroPositivo(op.tentativas, "O número de tentativas");
	inteiroPositivo(op.maxArquivos, "O teto de arquivos");
	const previa = prepararBase(op.previa, "a prévia");
	const atual = prepararBase(op.atual, "o site atual");
	const bases = [previa, atual];

	const origem = new Map([["/", "inicio"]]);
	for (const chave of op.lista ?? [])
		if (!origem.has(chave)) origem.set(chave, "lista");
	const fila = [...origem.keys()];
	const itens = [];
	const avisos = [];
	let naoConferidos = 0;

	if (fila.length > op.maxArquivos) {
		naoConferidos += fila.length - op.maxArquivos;
		fila.length = op.maxArquivos;
	}
	let aceitos = fila.length;

	// Páginas e estilos grandes demais para ler: os links deles não foram seguidos.
	const semRastrear = new Set();
	const descobrir = (chave, lado) => {
		if (!op.rastrear || lado.erro || !lado.tipo || !respondeu(lado)) return;
		const tipo = lado.tipo.startsWith("text/html")
			? "html"
			: lado.tipo.startsWith("text/css")
				? "css"
				: null;
		if (!tipo) return;
		if (lado.textoCortado) {
			semRastrear.add(chave);
			return;
		}
		if (!lado.texto) return;
		for (const link of extrairLinks(lado.texto, tipo, lado.urlFinal)) {
			const chave = chaveDe(new URL(link), bases);
			if (chave === null || origem.has(chave)) continue;
			origem.set(chave, "rastreio");
			if (aceitos >= op.maxArquivos) {
				naoConferidos++;
				continue;
			}
			aceitos++;
			fila.push(chave);
		}
	};

	const conferir = async (chave) => {
		const [ladoPrevia, ladoAtual] = await Promise.all([
			buscarLado(previa, chave, op, atual),
			buscarLado(atual, chave, op, previa),
		]);
		descobrir(chave, ladoPrevia);
		descobrir(chave, ladoAtual);
		const veredito = classificar(ladoPrevia, ladoAtual, op);
		// Arquivo semeado (robots.txt e afins) que nenhum lado tem não é notícia.
		if (
			origem.get(chave) === "semLink" &&
			veredito.situacao === "ausenteNosDois"
		)
			return;
		itens.push({
			caminho: chave,
			origem: origem.get(chave),
			situacao: veredito.situacao,
			...(veredito.motivos.length > 0 && { motivos: veredito.motivos }),
			...(veredito.observacoes.length > 0 && {
				observacoes: veredito.observacoes,
			}),
			...(veredito.primeiraDiferenca && {
				primeiraDiferenca: veredito.primeiraDiferenca,
			}),
			previa: resumoDoLado(ladoPrevia),
			atual: resumoDoLado(ladoAtual),
		});
	};

	// No máximo `concorrencia` arquivos por vez; cada um faz uma requisição por site.
	const esvaziarFila = () =>
		new Promise((terminar, falhar) => {
			let ativos = 0;
			const avancar = () => {
				while (ativos < op.concorrencia && fila.length > 0) {
					ativos++;
					conferir(fila.shift()).then(() => {
						ativos--;
						avancar();
					}, falhar);
				}
				if (ativos === 0 && fila.length === 0) terminar();
			};
			avancar();
		});
	await esvaziarFila();

	// Arquivos que ninguém cita mas todo navegador e buscador pede. Ficam fora do
	// teto: são três requisições a mais, e só entram no relatório se algum lado tiver.
	if (op.rastrear) {
		const semLink = CHAVES_SEM_LINK.filter((chave) => !origem.has(chave));
		for (const chave of semLink) origem.set(chave, "semLink");
		fila.push(...semLink);
		await esvaziarFila();
	}

	// Sonda: o que cada lado responde para um endereço que não existe.
	const [sondaPrevia, sondaAtual] = await Promise.all([
		buscarLado(previa, CHAVE_INEXISTENTE, op, atual),
		buscarLado(atual, CHAVE_INEXISTENTE, op, previa),
	]);
	for (const [nome, sonda] of [
		["A prévia", sondaPrevia],
		["O site atual", sondaAtual],
	]) {
		if (!sonda.erro && respondeu(sonda)) {
			avisos.push(
				`${nome} responde ${sonda.status} para um endereço que não existe. Um arquivo que falte nesse lado pode aparecer como "diferente" em vez de "falta".`,
			);
		}
	}
	if (
		!sondaPrevia.erro &&
		!sondaAtual.erro &&
		sondaPrevia.status !== sondaAtual.status
	) {
		avisos.push(
			`A resposta para um endereço que não existe é diferente: prévia ${sondaPrevia.status}, atual ${sondaAtual.status}. Confira a página de erro à mão.`,
		);
	}
	// Mesmo status, página de erro diferente (404.html não configurado num dos
	// lados, por exemplo). É aviso; com --estrito conta como diferença.
	const paginaDeErroDiferente =
		!sondaPrevia.erro &&
		!sondaAtual.erro &&
		sondaPrevia.status === sondaAtual.status &&
		sondaPrevia.sha256 !== sondaAtual.sha256;
	if (paginaDeErroDiferente) {
		avisos.push(
			`A página de erro (o que cada lado mostra para um endereço que não existe, resposta ${sondaPrevia.status}) tem conteúdo diferente: prévia ${sondaPrevia.bytes} bytes, atual ${sondaAtual.bytes} bytes. ${op.estrito ? "No modo estrito, conta como diferença." : "Confira a página de erro à mão; com --estrito, conta como diferença."}`,
		);
	}
	// Num site que responde 200 para o que não existe, arquivo faltando chega como
	// "diferente". Quando o conteúdo é o mesmo da resposta de endereço inexistente,
	// o relatório diz isso, sem mudar o grupo.
	for (const [nome, lado, sonda] of [
		["a prévia", "previa", sondaPrevia],
		["o site atual", "atual", sondaAtual],
	]) {
		if (sonda.erro || !respondeu(sonda) || !sonda.sha256) continue;
		for (const item of itens) {
			if (item.situacao !== "difere" || item[lado].sha256 !== sonda.sha256)
				continue;
			item.observacoes = [
				...(item.observacoes ?? []),
				`${nome} devolveu aqui o mesmo conteúdo que devolve para um endereço que não existe: provavelmente o arquivo falta n${nome}`,
			];
		}
	}
	if (naoConferidos > 0) {
		avisos.push(
			`Conferência incompleta: o teto de ${op.maxArquivos} arquivos foi atingido e ${naoConferidos} ficaram de fora. Aumente com --max-arquivos.`,
		);
	}
	const naoRastreados = [...semRastrear].sort();
	if (naoRastreados.length > 0) {
		avisos.push(
			`Conferência incompleta: ${naoRastreados.join(", ")} tem mais de ${LIMITE_TEXTO_GUARDADO / 1024 / 1024} MB e os links de dentro não foram seguidos. O conteúdo foi comparado, mas o que só esse arquivo cita pode ter ficado de fora. Passe esses arquivos pela --lista.`,
		);
	}
	// Nada para comparar não é "tudo igual": endereço errado dos dois lados, ou
	// lista de outro site, não pode sair com código 0.
	let semBase = false;
	const inicio = itens.find((item) => item.caminho === "/");
	if (inicio?.situacao === "ausenteNosDois") {
		semBase = true;
		avisos.push(
			`Conferência incompleta: a página inicial não existe em nenhum dos dois endereços (prévia ${inicio.previa.status}, atual ${inicio.atual.status}). Confira se os endereços estão certos.`,
		);
	}
	const daLista = itens.filter((item) => item.origem === "lista");
	if (
		daLista.length > 0 &&
		daLista.every((item) => item.situacao === "ausenteNosDois")
	) {
		semBase = true;
		avisos.push(
			`Conferência incompleta: nenhum dos ${daLista.length} arquivos da lista existe em nenhum dos dois endereços. Confira se a lista é deste site.`,
		);
	}

	itens.sort((a, b) =>
		a.caminho < b.caminho ? -1 : a.caminho > b.caminho ? 1 : 0,
	);
	const grupos = {};
	for (const grupo of Object.values(GRUPOS)) grupos[grupo] = [];
	for (const item of itens) grupos[GRUPOS[item.situacao]].push(item);

	const resumo = {
		total: itens.length,
		naoConferidos,
		naoRastreados: naoRastreados.length,
	};
	for (const grupo of Object.values(GRUPOS))
		resumo[grupo] = grupos[grupo].length;
	const haDiferenca =
		resumo.diferentes + resumo.faltamNaPrevia + resumo.faltamNoAtual > 0 ||
		(op.estrito && paginaDeErroDiferente);
	const incompleto =
		resumo.erros > 0 ||
		naoConferidos > 0 ||
		naoRastreados.length > 0 ||
		semBase;

	return {
		versao: 1,
		previa: previa.href,
		atual: atual.href,
		resultado: haDiferenca ? "diferente" : incompleto ? "incompleto" : "igual",
		codigoDeSaida: haDiferenca ? 1 : incompleto ? 2 : 0,
		resumo,
		enderecoInexistente: {
			previa: resumoDoLado(sondaPrevia),
			atual: resumoDoLado(sondaAtual),
			conteudoIgual: !paginaDeErroDiferente,
		},
		avisos,
		diferentes: grupos.diferentes,
		faltamNaPrevia: grupos.faltamNaPrevia,
		faltamNoAtual: grupos.faltamNoAtual,
		erros: grupos.erros,
		ausentesNosDois: grupos.ausentesNosDois,
		iguais: grupos.iguais,
	};
}

// ------------------------------------------------------------------ saída

// Caracteres de controle e de direção do texto (C0, C1, marcas bidi, largura zero).
const RE_CONTROLE =
	/[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

/**
 * Mostra um trecho vindo do site sem deixar ele agir: caractere de controle
 * (inclusive sequência de cor do terminal e inversão de direção do texto) vira
 * \u{...}, e o trecho vai entre crases, que é código no markdown do PR, onde
 * HTML, link e menção não valem.
 */
function comoCodigo(texto) {
	const limpo = texto.replace(RE_CONTROLE, (c) =>
		c === "\t" ? "\\t" : `\\u{${c.codePointAt(0).toString(16)}}`,
	);
	let maior = 0;
	for (const crases of limpo.match(/`+/g) ?? [])
		maior = Math.max(maior, crases.length);
	const cerca = "`".repeat(maior + 1);
	const folga = limpo.startsWith("`") || limpo.endsWith("`") ? " " : "";
	return `${cerca}${folga}${limpo}${folga}${cerca}`;
}

function statusDe(lado) {
	return lado.erro ? "erro" : String(lado.status);
}

/** Relatório em texto, para ler no terminal ou colar no PR. */
export function formatarTexto(relatorio) {
	const linhas = [];
	const { resumo } = relatorio;
	linhas.push("Comparação de sites");
	linhas.push(`  prévia: ${relatorio.previa}`);
	linhas.push(`  atual:  ${relatorio.atual}`);
	linhas.push(`  arquivos conferidos: ${resumo.total}`);

	const secao = (titulo, explicacao, itens, detalhar) => {
		linhas.push("");
		linhas.push(
			`${titulo} (${itens.length})${itens.length > 0 && explicacao ? ` — ${explicacao}` : ""}`,
		);
		for (const item of itens) {
			for (const linha of detalhar(item)) linhas.push(linha);
		}
	};
	const comStatus = (item) => [
		`  ${item.caminho}  (prévia ${statusDe(item.previa)}, atual ${statusDe(item.atual)})`,
	];

	secao("DIFERENTES", "", relatorio.diferentes, (item) => {
		const saida = [`  ${item.caminho}`];
		for (const motivo of item.motivos ?? []) saida.push(`      ${motivo}`);
		if (item.primeiraDiferenca) {
			const d = item.primeiraDiferenca;
			saida.push(
				`      primeira diferença na linha ${d.linha}${d.coluna ? `, coluna ${d.coluna}` : ""}:`,
			);
			const mostrar = (linha) =>
				linha === null || linha === undefined
					? "(sem essa linha)"
					: comoCodigo(linha);
			saida.push(`        prévia: ${mostrar(d.previa)}`);
			saida.push(`        atual:  ${mostrar(d.atual)}`);
		}
		for (const obs of item.observacoes ?? []) saida.push(`      obs.: ${obs}`);
		return saida;
	});
	secao(
		"FALTAM NA PRÉVIA",
		"existem no site atual e não na prévia",
		relatorio.faltamNaPrevia,
		comStatus,
	);
	secao(
		"FALTAM NO SITE ATUAL",
		"existem na prévia e não no site atual",
		relatorio.faltamNoAtual,
		comStatus,
	);
	secao("NÃO DEU PARA CONFERIR", "", relatorio.erros, (item) => {
		const saida = [`  ${item.caminho}`];
		for (const motivo of item.motivos ?? []) saida.push(`      ${motivo}`);
		return saida;
	});
	secao(
		"AUSENTES NOS DOIS",
		"citados ou listados, mas nenhum dos dois lados tem",
		relatorio.ausentesNosDois,
		comStatus,
	);
	secao("IGUAIS", "", relatorio.iguais, (item) => {
		const saida = [`  ${item.caminho}`];
		for (const obs of item.observacoes ?? []) saida.push(`      obs.: ${obs}`);
		return saida;
	});

	if (relatorio.avisos.length > 0) {
		linhas.push("");
		linhas.push("AVISOS");
		for (const aviso of relatorio.avisos) linhas.push(`  ${aviso}`);
	}

	linhas.push("");
	const contagem = `${resumo.iguais} iguais, ${resumo.diferentes} diferentes, ${resumo.faltamNaPrevia} faltam na prévia, ${resumo.faltamNoAtual} faltam no site atual, ${resumo.erros} sem conferir, ${resumo.ausentesNosDois} ausentes nos dois`;
	const titulo = {
		igual: "TUDO IGUAL",
		diferente: "HÁ DIFERENÇA",
		incompleto: "CONFERÊNCIA INCOMPLETA",
	}[relatorio.resultado];
	linhas.push(`Resultado: ${titulo} — ${contagem}.`);
	return `${linhas.join("\n")}\n`;
}

// -------------------------------------------------------------------- CLI

function numero(valor, nome) {
	if (valor === undefined) return undefined;
	const n = Number(valor);
	if (!Number.isFinite(n) || n <= 0)
		throw new ErroDeUso(`Valor inválido para ${nome}: "${valor}".`);
	return n;
}

async function lerTextoDaLista(caminho, tempoLimiteMs) {
	if (/^https?:\/\//i.test(caminho)) {
		const visivel = mascararCredenciais(caminho);
		let url;
		try {
			url = new URL(caminho);
		} catch {
			throw new ErroDeUso(`Endereço inválido para a lista: "${visivel}".`);
		}
		const autorizacao = separarCredenciais(url);
		try {
			const resposta = await fetch(url, {
				headers: {
					"user-agent": AGENTE,
					...(autorizacao && { authorization: autorizacao }),
				},
				signal: AbortSignal.timeout(tempoLimiteMs),
			});
			if (!resposta.ok) {
				await resposta.body?.cancel();
				throw new ErroDeUso(
					`Não consegui baixar a lista (${resposta.status}): ${visivel}`,
				);
			}
			const pedacos = [];
			let bytes = 0;
			for await (const pedaco of resposta.body ?? []) {
				bytes += pedaco.byteLength;
				if (bytes > LIMITE_LISTA)
					throw new ErroDeUso(
						`A lista passa de ${LIMITE_LISTA / 1024 / 1024} MB: ${visivel}`,
					);
				pedacos.push(pedaco);
			}
			return Buffer.concat(pedacos).toString("utf8");
		} catch (erro) {
			if (erro instanceof ErroDeUso) throw erro;
			throw new ErroDeUso(
				`Não consegui baixar a lista (${mensagemDeErro(erro, tempoLimiteMs)}): ${visivel}`,
			);
		}
	}
	try {
		return await readFile(caminho, "utf8");
	} catch (erro) {
		throw new ErroDeUso(
			`Não consegui ler a lista "${caminho}": ${erro.message}`,
		);
	}
}

/** Roda a ferramenta com os argumentos da linha de comando e devolve o código de saída. */
export async function executar(
	argumentos,
	{ saida = process.stdout, erros = process.stderr } = {},
) {
	try {
		let lido;
		try {
			lido = parseArgs({
				args: argumentos,
				allowPositionals: true,
				options: {
					lista: { type: "string" },
					"sem-rastreio": { type: "boolean", default: false },
					json: { type: "boolean", default: false },
					"salvar-json": { type: "string" },
					estrito: { type: "boolean", default: false },
					concorrencia: { type: "string" },
					"tempo-limite": { type: "string" },
					"max-arquivos": { type: "string" },
					ajuda: { type: "boolean", short: "h", default: false },
				},
			});
		} catch (erro) {
			throw new ErroDeUso(erro.message);
		}
		const { values: valores, positionals: enderecos } = lido;
		if (valores.ajuda) {
			saida.write(`${AJUDA}\n`);
			return 0;
		}
		if (enderecos.length !== 2) {
			throw new ErroDeUso(
				"Informe dois endereços: primeiro a prévia, depois o site atual.",
			);
		}
		const opcoes = {
			previa: enderecos[0],
			atual: enderecos[1],
			rastrear: !valores["sem-rastreio"],
			estrito: valores.estrito,
		};
		const concorrencia = numero(valores.concorrencia, "--concorrencia");
		const tempoLimite = numero(valores["tempo-limite"], "--tempo-limite");
		const maxArquivos = numero(valores["max-arquivos"], "--max-arquivos");
		if (concorrencia !== undefined) opcoes.concorrencia = concorrencia;
		// Aceita fração de segundo (0.5); o piso é 1 ms.
		if (tempoLimite !== undefined)
			opcoes.tempoLimiteMs = Math.max(1, Math.round(tempoLimite * 1000));
		if (opcoes.tempoLimiteMs > TEMPO_LIMITE_MAXIMO_MS)
			throw new ErroDeUso(
				`--tempo-limite não pode passar de ${Math.floor(TEMPO_LIMITE_MAXIMO_MS / 1000)} segundos.`,
			);
		if (maxArquivos !== undefined) opcoes.maxArquivos = maxArquivos;
		if (valores.lista !== undefined)
			opcoes.lista = lerLista(
				await lerTextoDaLista(
					valores.lista,
					opcoes.tempoLimiteMs ?? PADROES.tempoLimiteMs,
				),
			);

		const relatorio = await comparar(opcoes);
		const json = `${JSON.stringify(relatorio, null, 2)}\n`;
		// Imprime antes de gravar: se o caminho de --salvar-json não servir, o
		// relatório de uma comparação inteira não se perde.
		saida.write(valores.json ? json : formatarTexto(relatorio));
		if (valores["salvar-json"] !== undefined) {
			try {
				await writeFile(valores["salvar-json"], json);
			} catch (erro) {
				erros.write(
					`Erro: não consegui gravar o JSON em "${valores["salvar-json"]}": ${erro.message}\n`,
				);
				return relatorio.codigoDeSaida || 2;
			}
		}
		return relatorio.codigoDeSaida;
	} catch (erro) {
		if (erro instanceof ErroDeUso) {
			erros.write(`Erro: ${erro.message}\n\n${AJUDA}\n`);
			return 2;
		}
		erros.write(`Erro inesperado: ${erro?.stack ?? erro}\n`);
		return 2;
	}
}

async function chamadoDireto() {
	const alvo = process.argv[1];
	if (alvo === "-") return true; // veio pela entrada padrão: curl ... | node --input-type=module - a b
	if (!alvo) return false;
	try {
		return import.meta.url === pathToFileURL(await realpath(alvo)).href;
	} catch {
		return false;
	}
}

if (await chamadoDireto()) {
	process.exitCode = await executar(process.argv.slice(2));
}
