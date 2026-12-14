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
// 2 erro de uso ou conferência incompleta (algum arquivo não pôde ser buscado).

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
const CHAVE_INEXISTENTE = "/__comparar-sites-endereco-que-nao-existe";
const STATUS_REDIRECIONA = new Set([301, 302, 303, 307, 308]);
const STATUS_TENTA_DE_NOVO = new Set([429, 502, 503, 504]);

const AJUDA = `Uso: node scripts/comparar-sites.mjs <prévia> <site atual> [opções]

Compara os dois endereços arquivo por arquivo e mostra o que é igual,
o que difere e o que falta em cada lado.

Opções:
  --lista <arquivo>        lista de arquivos publicados gerada pelo CI (um caminho
                           por linha, ou JSON). Soma-se ao rastreio dos links.
  --sem-rastreio           confere só a lista (e a página inicial), sem seguir links
  --json                   imprime o resultado em JSON no lugar do texto
  --salvar-json <arquivo>  além do texto, grava o resultado em JSON nesse arquivo
  --estrito                redirecionamento ou tipo de conteúdo diferente também
                           conta como diferença (por padrão é só uma observação)
  --concorrencia <n>       requisições simultâneas em cada site (padrão ${PADROES.concorrencia})
  --tempo-limite <seg>     tempo máximo por requisição, em segundos (padrão ${PADROES.tempoLimiteMs / 1000})
  --max-arquivos <n>       teto de arquivos conferidos (padrão ${PADROES.maxArquivos})
  --ajuda                  mostra esta ajuda

Código de saída: 0 tudo igual; 1 há diferença ou arquivo faltando;
2 erro de uso ou conferência incompleta.`;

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

/** Valida o endereço recebido e devolve a base (sempre terminada em barra). */
export function prepararBase(endereco, nome) {
	let url;
	try {
		url = new URL(endereco);
	} catch {
		throw new ErroDeUso(
			`Endereço inválido para ${nome}: "${endereco}". Use o endereço completo, com https://`,
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ErroDeUso(
			`Endereço inválido para ${nome}: "${endereco}". Só http e https.`,
		);
	}
	url.hash = "";
	url.search = "";
	if (!url.pathname.endsWith("/")) url.pathname += "/";
	return url;
}

/** Caminho relativo à base ("/css/site.css"), ou null se a URL for de fora do site. */
export function chaveDe(url, bases) {
	for (const base of bases) {
		if (url.origin !== base.origin) continue;
		if (url.pathname === base.pathname.slice(0, -1)) return "/";
		if (!url.pathname.startsWith(base.pathname)) continue;
		return normalizarCaminho(url.pathname.slice(base.pathname.length - 1));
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
		if (caminho !== "") chaves.add(normalizarCaminho(`/${caminho}`));
	}
	return [...chaves];
}

const RE_ATRIBUTO =
	/[\s"'](href|src|poster|data-src|srcset|data-srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const RE_CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi;
const RE_CSS_IMPORT = /@import\s+(?:"([^"]+)"|'([^']+)')/gi;
const RE_BASE = /<base\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

function semEntidades(valor) {
	return valor
		.replaceAll("&amp;", "&")
		.replaceAll("&#38;", "&")
		.replaceAll("&#x26;", "&");
}

/**
 * Tira de um HTML ou CSS os endereços citados (links, imagens, scripts, estilos,
 * fontes). Devolve URLs absolutas http(s), sem repetição. `tipo` é "html" ou "css".
 */
export function extrairLinks(texto, tipo, enderecoDaPagina) {
	let base = enderecoDaPagina;
	const brutos = [];
	if (tipo === "html") {
		const marcaBase = RE_BASE.exec(texto);
		if (marcaBase) {
			try {
				base = new URL(
					semEntidades(marcaBase[1] ?? marcaBase[2] ?? marcaBase[3]),
					enderecoDaPagina,
				);
			} catch {
				// <base> inválido: segue com o endereço da própria página.
			}
		}
		for (const achado of texto.matchAll(RE_ATRIBUTO)) {
			const valor = semEntidades(achado[2] ?? achado[3] ?? achado[4] ?? "");
			if (achado[1].toLowerCase().endsWith("srcset")) {
				for (const parte of valor.split(","))
					brutos.push(parte.trim().split(/\s+/)[0]);
			} else {
				brutos.push(valor);
			}
		}
	}
	for (const achado of texto.matchAll(RE_CSS_URL))
		brutos.push(achado[1] ?? achado[2] ?? achado[3]);
	for (const achado of texto.matchAll(RE_CSS_IMPORT))
		brutos.push(achado[1] ?? achado[2]);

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
		if (resposta.body) {
			for await (const pedaco of resposta.body) {
				hash.update(pedaco);
				bytes += pedaco.byteLength;
				if (pedacos) {
					if (bytes > LIMITE_TEXTO_GUARDADO) pedacos = null;
					else pedacos.push(pedaco);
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
async function buscarLado(base, chave, op) {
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
					urlFinal: url,
				};
			}
			const destino = new URL(r.destino, url);
			const chaveDestino = chaveDe(destino, [base]);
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
			url = destino;
		}
	} catch (erro) {
		return { erro: mensagemDeErro(erro, op.tempoLimiteMs), redirecionamentos };
	}
}

// -------------------------------------------------------------- comparação

function primeiraDiferenca(textoPrevia, textoAtual) {
	if (textoPrevia === null || textoAtual === null) return undefined;
	const cortar = (linha) =>
		linha === undefined
			? null
			: linha.length > 160
				? `${linha.slice(0, 160)}…`
				: linha;
	const a = textoPrevia.split("\n");
	const b = textoAtual.split("\n");
	const total = Math.max(a.length, b.length);
	for (let i = 0; i < total; i++) {
		if (a[i] !== b[i])
			return { linha: i + 1, previa: cortar(a[i]), atual: cortar(b[i]) };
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

/** Decide em que grupo o arquivo cai. Devolve { situacao, motivos, observacoes, primeiraDiferenca? }. */
export function classificar(previa, atual, { estrito = false } = {}) {
	const motivos = [];
	const observacoes = [];
	if (previa.erro || atual.erro) {
		if (previa.erro) motivos.push(`prévia: ${previa.erro}`);
		if (atual.erro) motivos.push(`atual: ${atual.erro}`);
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
	inteiroPositivo(op.tempoLimiteMs, "O tempo limite");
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

	const descobrir = (lado) => {
		if (!op.rastrear || lado.erro || !lado.texto || !respondeu(lado)) return;
		const tipo = lado.tipo.startsWith("text/html")
			? "html"
			: lado.tipo.startsWith("text/css")
				? "css"
				: null;
		if (!tipo) return;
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
			buscarLado(previa, chave, op),
			buscarLado(atual, chave, op),
		]);
		descobrir(ladoPrevia);
		descobrir(ladoAtual);
		const veredito = classificar(ladoPrevia, ladoAtual, op);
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
	await new Promise((terminar, falhar) => {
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

	// Sonda: o que cada lado responde para um endereço que não existe.
	const [sondaPrevia, sondaAtual] = await Promise.all([
		buscarLado(previa, CHAVE_INEXISTENTE, op),
		buscarLado(atual, CHAVE_INEXISTENTE, op),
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

	itens.sort((a, b) =>
		a.caminho < b.caminho ? -1 : a.caminho > b.caminho ? 1 : 0,
	);
	const grupos = {};
	for (const grupo of Object.values(GRUPOS)) grupos[grupo] = [];
	for (const item of itens) grupos[GRUPOS[item.situacao]].push(item);

	const resumo = { total: itens.length, naoConferidos };
	for (const grupo of Object.values(GRUPOS))
		resumo[grupo] = grupos[grupo].length;
	const haDiferenca =
		resumo.diferentes + resumo.faltamNaPrevia + resumo.faltamNoAtual > 0;
	const incompleto = resumo.erros > 0 || naoConferidos > 0;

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
			saida.push(`      primeira diferença na linha ${d.linha}:`);
			saida.push(`        prévia: ${d.previa ?? "(sem essa linha)"}`);
			saida.push(`        atual:  ${d.atual ?? "(sem essa linha)"}`);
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

async function lerTextoDaLista(caminho) {
	if (/^https?:\/\//i.test(caminho)) {
		const resposta = await fetch(caminho, {
			headers: { "user-agent": AGENTE },
			signal: AbortSignal.timeout(PADROES.tempoLimiteMs),
		});
		if (!resposta.ok)
			throw new ErroDeUso(
				`Não consegui baixar a lista (${resposta.status}): ${caminho}`,
			);
		return resposta.text();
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
		if (tempoLimite !== undefined)
			opcoes.tempoLimiteMs = Math.round(tempoLimite * 1000);
		if (maxArquivos !== undefined) opcoes.maxArquivos = maxArquivos;
		if (valores.lista !== undefined)
			opcoes.lista = lerLista(await lerTextoDaLista(valores.lista));

		const relatorio = await comparar(opcoes);
		const json = `${JSON.stringify(relatorio, null, 2)}\n`;
		if (valores["salvar-json"] !== undefined)
			await writeFile(valores["salvar-json"], json);
		saida.write(valores.json ? json : formatarTexto(relatorio));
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
