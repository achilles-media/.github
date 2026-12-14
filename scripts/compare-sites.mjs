#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULTS = Object.freeze({
	concurrency: 4,
	timeoutMs: 60_000,
	retries: 2,
	retryDelayMs: 500,
	maxFiles: 5000,
	maxRedirects: 10,
});

const USER_AGENT = "compare-sites/1 (Achilles Media; preview verification)";
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_LIST_BYTES = 10 * 1024 * 1024;
// Probe soft 404 responses independently from the real asset list.
const MISSING_KEY = "/__compare-sites-endereco-que-nao-existe";
const UNLINKED_KEYS = ["/robots.txt", "/sitemap.xml", "/favicon.ico"];
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const SNIPPET_WIDTH = 160;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

const HELP = `Uso: node scripts/compare-sites.mjs <prévia> <site atual> [opções]

Compara os dois endereços arquivo por arquivo e mostra o que é igual,
o que difere e o que falta em cada lado.

Opções:
  --list <arquivo>        lista de arquivos publicados gerada pelo CI (um caminho
                           por linha, ou JSON). Pode ser um endereço http(s).
                           Soma-se ao rastreio dos links.
  --no-crawl           confere só a lista (e a página inicial), sem seguir links
  --json                   imprime o resultado em JSON no lugar do texto
  --save-json <arquivo>  além do texto, grava o resultado em JSON nesse arquivo
  --strict                redirecionamento ou tipo de conteúdo diferente também
                           conta como diferença (por padrão é só uma observação)
  --concurrency <n>       requisições simultâneas em cada site (padrão ${DEFAULTS.concurrency})
  --timeout <seg>     tempo máximo por requisição, em segundos; aceita fração,
                           como 0.5 (padrão ${DEFAULTS.timeoutMs / 1000})
  --max-files <n>       teto de arquivos conferidos (padrão ${DEFAULTS.maxFiles})
  --help, -h              mostra esta ajuda

Código de saída: 0 tudo igual; 1 há diferença ou arquivo faltando;
2 erro de uso ou conferência incompleta (erro de rede ou do servidor, tempo
esgotado, teto atingido, página grande demais para rastrear, página inicial
ou lista inteira ausente nos dois lados).`;

export class UsageError extends Error {}

function decode(snippet) {
	try {
		return decodeURIComponent(snippet);
	} catch {
		return snippet;
	}
}

export function normalizePath(path) {
	return path
		.split("/")
		.map((snippet) => encodeURIComponent(decode(snippet)))
		.join("/");
}

export function redactCredentials(address) {
	return String(address).replace(/\/\/[^/?#@]*@/, "//***@");
}

// Keep credentials out of URLs, reports and redirected requests.
const AUTHORIZATION = new WeakMap();

function splitCredentials(url) {
	if (url.username === "" && url.password === "") return null;
	const pair = `${decode(url.username)}:${decode(url.password)}`;
	url.username = "";
	url.password = "";
	return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

export function prepareBase(address, name) {
	let url;
	try {
		url = new URL(address);
	} catch {
		throw new UsageError(
			`Endereço inválido para ${name}: "${redactCredentials(address)}". Use o endereço completo, com https://`,
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new UsageError(
			`Endereço inválido para ${name}: "${redactCredentials(address)}". Só http e https.`,
		);
	}
	const authorization = splitCredentials(url);
	if (authorization) AUTHORIZATION.set(url, authorization);
	url.hash = "";
	url.search = "";
	if (!url.pathname.endsWith("/")) url.pathname += "/";
	return url;
}

export function keyFor(url, bases) {
	for (const base of bases) {
		if (url.origin !== base.origin) continue;
		if (url.pathname === base.pathname.slice(0, -1)) return `/${url.search}`;
		if (!url.pathname.startsWith(base.pathname)) continue;
		return (
			normalizePath(url.pathname.slice(base.pathname.length - 1)) + url.search
		);
	}
	return null;
}

function urlFor(base, key) {
	return new URL(base.origin + base.pathname.slice(0, -1) + key);
}

function itemPath(item) {
	if (typeof item === "string") return item;
	if (item && typeof item === "object") {
		for (const field of [
			"caminho",
			"path",
			"arquivo",
			"file",
			"nome",
			"name",
		]) {
			if (typeof item[field] === "string") return item[field];
		}
	}
	return null;
}

// Accept legacy Portuguese inventory keys as well as English file lists.
export function readList(text) {
	let items = null;
	const clean = text.replace(/^﻿/, "").trim();
	if (clean.startsWith("[") || clean.startsWith("{")) {
		let data;
		try {
			data = JSON.parse(clean);
		} catch (error) {
			throw new UsageError(
				`A lista parece JSON mas não pôde ser lida: ${error.message}`,
			);
		}
		if (!Array.isArray(data)) {
			const field = ["arquivos", "files", "publicados", "assets"].find((c) =>
				Array.isArray(data[c]),
			);
			if (!field)
				throw new UsageError(
					'A lista em JSON precisa ser uma lista ou ter o campo "arquivos".',
				);
			data = data[field];
		}
		items = data.map((item) => {
			const path = itemPath(item);
			if (path === null)
				throw new UsageError(
					`Item da lista sem caminho: ${JSON.stringify(item)}`,
				);
			return path;
		});
	} else {
		items = clean
			.split(/\r?\n/)
			.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
	}
	const keys = new Set();
	for (const item of items) {
		const path = item
			.trim()
			.replaceAll("\\", "/")
			.replace(/^(\.?\/)+/, "");
		if (path !== "") keys.add(removeDotSegments(normalizePath(`/${path}`)));
	}
	return [...keys];
}

function removeDotSegments(key) {
	const segments = [];
	for (const snippet of key.split("/").slice(1)) {
		if (snippet === ".") continue;
		if (snippet === "..") {
			if (segments.length === 0)
				throw new UsageError(
					`Caminho da lista sai do site com "..": ${JSON.stringify(decode(key))}`,
				);
			segments.pop();
			continue;
		}
		segments.push(snippet);
	}
	return `/${segments.join("/")}`;
}

const ATTRIBUTE_RE =
	/[\s"'](href|xlink:href|src|poster|data-src|srcset|data-srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const HREF_RE = /[\s"']href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const SPACE_RE = /\s/;
const UNQUOTED_URL_END_RE = /[\s'"()]/;

function matcher(text, marker) {
	let found = -2;
	return (fromIndex) => {
		if (found !== -1 && found < fromIndex)
			found = text.indexOf(marker, fromIndex);
		return found;
	};
}

function skipSpaces(text, fromIndex) {
	let i = fromIndex;
	while (i < text.length && SPACE_RE.test(text[i])) i++;
	return i;
}

function collectCssUrls(text, rawValues) {
	const nextIndex = { '"': matcher(text, '"'), "'": matcher(text, "'") };
	const start = /url\(/gi;
	while (start.exec(text)) {
		let i = skipSpaces(text, start.lastIndex);
		let fromIndex;
		let until;
		const quotes = text[i];
		if (quotes === '"' || quotes === "'") {
			fromIndex = i + 1;
			until = nextIndex[quotes](fromIndex);
			if (until === -1) continue;
			i = until + 1;
		} else {
			fromIndex = i;
			while (i < text.length && !UNQUOTED_URL_END_RE.test(text[i])) i++;
			until = i;
			if (until === fromIndex) continue;
		}
		i = skipSpaces(text, i);
		if (text[i] !== ")") continue;
		rawValues.push(text.slice(fromIndex, until));
		start.lastIndex = i + 1;
	}
}

function collectCssImports(text, rawValues) {
	const nextIndex = { '"': matcher(text, '"'), "'": matcher(text, "'") };
	const start = /@import\s+(["'])/gi;
	for (let found = start.exec(text); found; found = start.exec(text)) {
		const until = nextIndex[found[1]](start.lastIndex);
		if (until === -1) continue;
		rawValues.push(text.slice(start.lastIndex, until));
		start.lastIndex = until + 1;
	}
}

function getBaseHref(text) {
	const tagEnd = matcher(text, ">");
	const start = /<base(?=\s)/gi;
	while (start.exec(text)) {
		const end = tagEnd(start.lastIndex);
		const marker = text.slice(start.lastIndex, end === -1 ? text.length : end);
		const found = HREF_RE.exec(marker);
		if (found) return found[1] ?? found[2] ?? found[3];
		if (end === -1) return null;
		start.lastIndex = end + 1;
	}
	return null;
}

const ENTITIES = Object.freeze({
	amp: "&",
	quot: '"',
	apos: "'",
	lt: "<",
	gt: ">",
});

function decodeEntities(value) {
	return value.replace(
		/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|quot|apos|lt|gt));/gi,
		(integer, decimal, hex, name) => {
			if (name) return ENTITIES[name.toLowerCase()];
			const code = decimal
				? Number.parseInt(decimal, 10)
				: Number.parseInt(hex, 16);
			return code > 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: integer;
		},
	);
}

function parseSrcset(value) {
	const addresses = [];
	let i = 0;
	while (i < value.length) {
		while (i < value.length && (value[i] === "," || SPACE_RE.test(value[i])))
			i++;
		const fromIndex = i;
		while (i < value.length && !SPACE_RE.test(value[i])) i++;
		let address = value.slice(fromIndex, i);
		if (address.endsWith(",")) {
			address = address.replace(/,+$/, "");
		} else {
			const comma = value.indexOf(",", i);
			i = comma === -1 ? value.length : comma + 1;
		}
		if (address !== "") addresses.push(address);
	}
	return addresses;
}

export function extractLinks(text, type, pageUrl) {
	let base = pageUrl;
	const rawValues = [];
	if (type === "html") {
		const baseHref = getBaseHref(text);
		if (baseHref !== null) {
			try {
				base = new URL(decodeEntities(baseHref), pageUrl);
			} catch {}
		}
		for (const found of text.matchAll(ATTRIBUTE_RE)) {
			const value = decodeEntities(found[2] ?? found[3] ?? found[4] ?? "");
			if (found[1].toLowerCase().endsWith("srcset")) {
				rawValues.push(...parseSrcset(value));
			} else {
				rawValues.push(value);
			}
		}
	}
	const fromCss = [];
	collectCssUrls(type === "html" ? decodeEntities(text) : text, fromCss);
	collectCssImports(text, fromCss);
	rawValues.push(...fromCss);

	const urls = new Set();
	for (const raw of rawValues) {
		const value = (raw ?? "").trim();
		if (value === "" || value.startsWith("#")) continue;
		let url;
		try {
			url = new URL(value, base);
		} catch {
			continue;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") continue;
		url.hash = "";
		urls.add(url.href);
	}
	return [...urls];
}

function contentType(header) {
	return (header ?? "").toLowerCase().replaceAll(/\s+/g, "");
}

function isText(type) {
	return /^text\/|javascript|json|xml|svg/.test(type);
}

function errorMessage(error, timeoutMs) {
	if (error?.name === "AbortError" || error?.name === "TimeoutError") {
		return `tempo esgotado (${timeoutMs / 1000} s)`;
	}
	const cause = error?.cause?.code ?? error?.cause?.message;
	return cause
		? `${error.message} (${cause})`
		: String(error?.message ?? error);
}

async function fetchOnce(url, op) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), op.timeoutMs);
	try {
		const response = await fetch(url, {
			redirect: "manual",
			signal: controller.signal,
			headers: {
				"user-agent": USER_AGENT,
				accept: "*/*",
				"cache-control": "no-cache",
				...(op.authorization && { authorization: op.authorization }),
			},
		});
		const type = contentType(response.headers.get("content-type"));
		const destination = response.headers.get("location");
		if (REDIRECT_STATUSES.has(response.status) && destination) {
			await response.body?.cancel();
			return { status: response.status, destination };
		}
		const hash = createHash("sha256");
		let bytes = 0;
		let chunks = isText(type) ? [] : null;
		let truncated = false;
		if (response.body) {
			for await (const chunk of response.body) {
				hash.update(chunk);
				bytes += chunk.byteLength;
				if (chunks) {
					if (bytes > MAX_TEXT_BYTES) {
						chunks = null;
						truncated = true;
					} else chunks.push(chunk);
				}
			}
		}
		const text = chunks ? Buffer.concat(chunks).toString("utf8") : null;
		return {
			status: response.status,
			type,
			bytes,
			sha256: hash.digest("hex"),
			text,
			truncated,
		};
	} finally {
		clearTimeout(timer);
	}
}

async function fetchWithRetries(url, op) {
	for (let attempt = 1; ; attempt++) {
		const last = attempt >= op.retries;
		try {
			const result = await fetchOnce(url, op);
			if (last || !RETRY_STATUSES.has(result.status)) return result;
		} catch (error) {
			if (last) throw error;
		}
		await new Promise((ok) => setTimeout(ok, op.retryDelayMs * attempt));
	}
}

async function fetchSide(base, key, options, otherBase = base) {
	const op = { ...options, authorization: AUTHORIZATION.get(base) };
	let url = urlFor(base, key);
	const redirects = [];
	try {
		for (;;) {
			const r = await fetchWithRetries(url, op);
			if (r.destination === undefined) {
				return {
					status: r.status,
					type: r.type,
					bytes: r.bytes,
					sha256: r.sha256,
					redirects,
					text: r.text,
					truncated: r.truncated,
					finalUrl: url,
				};
			}
			const destination = new URL(r.destination, url);
			destination.username = "";
			destination.password = "";
			const targetKey = keyFor(destination, [base, otherBase]);
			if (targetKey === null) {
				return {
					status: r.status,
					externalTarget: destination.href,
					redirects,
				};
			}
			if (redirects.length >= op.maxRedirects) {
				return {
					error: `redirecionamentos demais (mais de ${op.maxRedirects})`,
					redirects,
				};
			}
			redirects.push(targetKey);
			url = urlFor(base, targetKey);
		}
	} catch (error) {
		return { error: errorMessage(error, op.timeoutMs), redirects };
	}
}

function firstDifference(previewText, currentText) {
	if (previewText === null || currentText === null) return undefined;
	const a = previewText.split("\n");
	const b = currentText.split("\n");
	const total = Math.max(a.length, b.length);
	for (let i = 0; i < total; i++) {
		if (a[i] === b[i]) continue;
		const common = Math.min(a[i]?.length ?? 0, b[i]?.length ?? 0);
		let column = 0;
		while (column < common && a[i][column] === b[i][column]) column++;
		const larger = Math.max(a[i]?.length ?? 0, b[i]?.length ?? 0);
		const fromIndex = larger > SNIPPET_WIDTH ? Math.max(0, column - 40) : 0;
		const truncate = (line) => {
			if (line === undefined) return null;
			const snippet = line.slice(fromIndex, fromIndex + SNIPPET_WIDTH);
			return `${fromIndex > 0 ? "…" : ""}${snippet}${line.length > fromIndex + SNIPPET_WIDTH ? "…" : ""}`;
		};
		return {
			line: i + 1,
			column: column + 1,
			preview: truncate(a[i]),
			current: truncate(b[i]),
		};
	}
	return undefined;
}

function summarizeSide(side) {
	const summary = {};
	for (const field of [
		"status",
		"type",
		"bytes",
		"sha256",
		"externalTarget",
		"error",
	]) {
		if (side[field] !== undefined) summary[field] = side[field];
	}
	if (side.redirects.length > 0) summary.redirects = side.redirects;
	return summary;
}

const missing = (side) => side.status === 404 || side.status === 410;
const responded = (side) => side.status < 400;
const failed = (side) => side.status >= 500 || side.status === 429;

export function classify(preview, current, { strict = false } = {}) {
	const reasons = [];
	const notes = [];
	if (preview.error || current.error) {
		if (preview.error) reasons.push(`prévia: ${preview.error}`);
		if (current.error) reasons.push(`atual: ${current.error}`);
		return { outcome: "error", reasons, notes };
	}
	if (failed(preview) || failed(current)) {
		for (const [name, side] of [
			["prévia", preview],
			["atual", current],
		]) {
			if (failed(side))
				reasons.push(
					`${name}: respondeu ${side.status} (${side.status === 429 ? "requisições demais" : "erro do servidor"})`,
				);
		}
		return { outcome: "error", reasons, notes };
	}
	if (missing(preview) && missing(current))
		return { outcome: "missingFromBoth", reasons, notes };
	if (missing(preview) && responded(current))
		return { outcome: "missingFromPreview", reasons, notes };
	if (missing(current) && responded(preview))
		return { outcome: "missingFromCurrent", reasons, notes };
	if (preview.status !== current.status) {
		reasons.push(
			`resposta diferente (prévia ${preview.status}, atual ${current.status})`,
		);
		return { outcome: "differs", reasons, notes };
	}
	if (!responded(preview)) {
		reasons.push(`os dois responderam ${preview.status}`);
		return { outcome: "error", reasons, notes };
	}

	let difference;
	if (preview.externalTarget !== current.externalTarget) {
		reasons.push(
			`redireciona para lugares diferentes (prévia ${preview.externalTarget ?? "não redireciona para fora"}, atual ${current.externalTarget ?? "não redireciona para fora"})`,
		);
	} else if (preview.sha256 !== current.sha256) {
		reasons.push(
			`conteúdo diferente (prévia ${preview.bytes} bytes, atual ${current.bytes} bytes)`,
		);
		difference = firstDifference(preview.text ?? null, current.text ?? null);
	}

	const secondary = [];
	if (preview.redirects.join(" ") !== current.redirects.join(" ")) {
		const describeSide = (side) =>
			side.redirects.length > 0
				? `vai para ${side.redirects.join(" → ")}`
				: "responde direto";
		secondary.push(
			`redirecionamento diferente (prévia ${describeSide(preview)}, atual ${describeSide(current)})`,
		);
	}
	if (preview.type !== current.type) {
		secondary.push(
			`tipo de conteúdo diferente (prévia ${preview.type || "sem tipo"}, atual ${current.type || "sem tipo"})`,
		);
	}
	(strict ? reasons : notes).push(...secondary);

	const result = {
		outcome: reasons.length > 0 ? "differs" : "match",
		reasons,
		notes,
	};
	if (difference) result.firstDifference = difference;
	return result;
}

const GROUPS = Object.freeze({
	match: "matches",
	differs: "differencesFound",
	missingFromPreview: "missingInPreview",
	missingFromCurrent: "missingInCurrent",
	missingFromBoth: "missingInBoth",
	error: "errors",
});

function positiveNumber(value, name) {
	if (!Number.isFinite(value) || value <= 0)
		throw new UsageError(`${name} precisa ser um número maior que zero.`);
	return value;
}

function positiveInteger(value, name) {
	if (!Number.isInteger(value) || value < 1)
		throw new UsageError(
			`${name} precisa ser um número inteiro maior que zero.`,
		);
	return value;
}

export async function compare(options) {
	const op = {
		...DEFAULTS,
		crawl: true,
		strict: false,
		list: null,
		...options,
	};
	positiveInteger(op.concurrency, "A concorrência");
	positiveNumber(op.timeoutMs, "O tempo limite");
	if (op.timeoutMs > MAX_TIMEOUT_MS)
		throw new UsageError(
			`O tempo limite não pode passar de ${Math.floor(MAX_TIMEOUT_MS / 1000)} segundos.`,
		);
	positiveInteger(op.retries, "O número de tentativas");
	positiveInteger(op.maxFiles, "O teto de arquivos");
	const preview = prepareBase(op.preview, "a prévia");
	const current = prepareBase(op.current, "o site atual");
	const bases = [preview, current];

	const source = new Map([["/", "start"]]);
	for (const key of op.list ?? [])
		if (!source.has(key)) source.set(key, "list");
	const queue = [...source.keys()];
	const items = [];
	const warnings = [];
	let unchecked = 0;

	if (queue.length > op.maxFiles) {
		unchecked += queue.length - op.maxFiles;
		queue.length = op.maxFiles;
	}
	let allowed = queue.length;

	const skipCrawl = new Set();
	const discover = (key, side) => {
		if (!op.crawl || side.error || !side.type || !responded(side)) return;
		const type = side.type.startsWith("text/html")
			? "html"
			: side.type.startsWith("text/css")
				? "css"
				: null;
		if (!type) return;
		if (side.truncated) {
			skipCrawl.add(key);
			return;
		}
		if (!side.text) return;
		for (const link of extractLinks(side.text, type, side.finalUrl)) {
			const key = keyFor(new URL(link), bases);
			if (key === null || source.has(key)) continue;
			source.set(key, "rastreio");
			if (allowed >= op.maxFiles) {
				unchecked++;
				continue;
			}
			allowed++;
			queue.push(key);
		}
	};

	const check = async (key) => {
		const [previewSide, currentSide] = await Promise.all([
			fetchSide(preview, key, op, current),
			fetchSide(current, key, op, preview),
		]);
		discover(key, previewSide);
		discover(key, currentSide);
		const verdict = classify(previewSide, currentSide, op);
		if (source.get(key) === "semLink" && verdict.outcome === "missingFromBoth")
			return;
		items.push({
			path: key,
			source: source.get(key),
			outcome: verdict.outcome,
			...(verdict.reasons.length > 0 && { reasons: verdict.reasons }),
			...(verdict.notes.length > 0 && {
				notes: verdict.notes,
			}),
			...(verdict.firstDifference && {
				firstDifference: verdict.firstDifference,
			}),
			preview: summarizeSide(previewSide),
			current: summarizeSide(currentSide),
		});
	};

	const drainQueue = () =>
		new Promise((finish, fail) => {
			let active = 0;
			const advance = () => {
				while (active < op.concurrency && queue.length > 0) {
					active++;
					check(queue.shift()).then(() => {
						active--;
						advance();
					}, fail);
				}
				if (active === 0 && queue.length === 0) finish();
			};
			advance();
		});
	await drainQueue();

	if (op.crawl) {
		const unlinked = UNLINKED_KEYS.filter((key) => !source.has(key));
		for (const key of unlinked) source.set(key, "semLink");
		queue.push(...unlinked);
		await drainQueue();
	}

	const [previewProbe, currentProbe] = await Promise.all([
		fetchSide(preview, MISSING_KEY, op, current),
		fetchSide(current, MISSING_KEY, op, preview),
	]);
	for (const [name, probe] of [
		["A prévia", previewProbe],
		["O site atual", currentProbe],
	]) {
		if (!probe.error && responded(probe)) {
			warnings.push(
				`${name} responde ${probe.status} para um endereço que não existe. Um arquivo que falte nesse lado pode aparecer como "different" em vez de "falta".`,
			);
		}
	}
	if (
		!previewProbe.error &&
		!currentProbe.error &&
		previewProbe.status !== currentProbe.status
	) {
		warnings.push(
			`A resposta para um endereço que não existe é diferente: prévia ${previewProbe.status}, atual ${currentProbe.status}. Confira a página de erro à mão.`,
		);
	}
	const errorPageDiffers =
		!previewProbe.error &&
		!currentProbe.error &&
		previewProbe.status === currentProbe.status &&
		previewProbe.sha256 !== currentProbe.sha256;
	if (errorPageDiffers) {
		warnings.push(
			`A página de erro (o que cada lado mostra para um endereço que não existe, resposta ${previewProbe.status}) tem conteúdo diferente: prévia ${previewProbe.bytes} bytes, atual ${currentProbe.bytes} bytes. ${op.strict ? "No modo estrito, conta como diferença." : "Confira a página de erro à mão; com --strict, conta como diferença."}`,
		);
	}
	for (const [name, side, probe] of [
		["a prévia", "preview", previewProbe],
		["o site atual", "current", currentProbe],
	]) {
		if (probe.error || !responded(probe) || !probe.sha256) continue;
		for (const item of items) {
			if (item.outcome !== "differs" || item[side].sha256 !== probe.sha256)
				continue;
			item.notes = [
				...(item.notes ?? []),
				`${name} devolveu aqui o mesmo conteúdo que devolve para um endereço que não existe: provavelmente o arquivo falta n${name}`,
			];
		}
	}
	if (unchecked > 0) {
		warnings.push(
			`Conferência incompleta: o teto de ${op.maxFiles} arquivos foi atingido e ${unchecked} ficaram de fora. Aumente com --max-files.`,
		);
	}
	const uncrawled = [...skipCrawl].sort();
	if (uncrawled.length > 0) {
		warnings.push(
			`Conferência incompleta: ${uncrawled.join(", ")} tem mais de ${MAX_TEXT_BYTES / 1024 / 1024} MB e os links de dentro não foram seguidos. O conteúdo foi comparado, mas o que só esse arquivo cita pode ter ficado de fora. Passe esses arquivos pela --list.`,
		);
	}
	let withoutBase = false;
	const start = items.find((item) => item.path === "/");
	if (start?.outcome === "missingFromBoth") {
		withoutBase = true;
		warnings.push(
			`Conferência incompleta: a página inicial não existe em nenhum dos dois endereços (prévia ${start.preview.status}, atual ${start.current.status}). Confira se os endereços estão certos.`,
		);
	}
	const fromList = items.filter((item) => item.source === "list");
	if (
		fromList.length > 0 &&
		fromList.every((item) => item.outcome === "missingFromBoth")
	) {
		withoutBase = true;
		warnings.push(
			`Conferência incompleta: nenhum dos ${fromList.length} arquivos da lista existe em nenhum dos dois endereços. Confira se a lista é deste site.`,
		);
	}

	items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const groups = {};
	for (const group of Object.values(GROUPS)) groups[group] = [];
	for (const item of items) groups[GROUPS[item.outcome]].push(item);

	const summary = {
		total: items.length,
		unchecked,
		uncrawled: uncrawled.length,
	};
	for (const group of Object.values(GROUPS))
		summary[group] = groups[group].length;
	const hasDifference =
		summary.differencesFound +
			summary.missingInPreview +
			summary.missingInCurrent >
			0 ||
		(op.strict && errorPageDiffers);
	const incomplete =
		summary.errors > 0 || unchecked > 0 || uncrawled.length > 0 || withoutBase;

	return {
		version: 1,
		preview: preview.href,
		current: current.href,
		result: hasDifference ? "different" : incomplete ? "incomplete" : "match",
		exitCode: hasDifference ? 1 : incomplete ? 2 : 0,
		summary,
		missingUrl: {
			preview: summarizeSide(previewProbe),
			current: summarizeSide(currentProbe),
			sameContent: !errorPageDiffers,
		},
		warnings,
		differencesFound: groups.differencesFound,
		missingInPreview: groups.missingInPreview,
		missingInCurrent: groups.missingInCurrent,
		errors: groups.errors,
		missingInBoth: groups.missingInBoth,
		matches: groups.matches,
	};
}

const CONTROL_RE =
	/[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

function asCode(text) {
	const clean = text.replace(CONTROL_RE, (c) =>
		c === "\t" ? "\\t" : `\\u{${c.codePointAt(0).toString(16)}}`,
	);
	let larger = 0;
	for (const backticks of clean.match(/`+/g) ?? [])
		larger = Math.max(larger, backticks.length);
	const fence = "`".repeat(larger + 1);
	const padding = clean.startsWith("`") || clean.endsWith("`") ? " " : "";
	return `${fence}${padding}${clean}${padding}${fence}`;
}

function getStatus(side) {
	return side.error ? "error" : String(side.status);
}

export function formatText(report) {
	const lines = [];
	const { summary } = report;
	lines.push("Comparação de sites");
	lines.push(`  prévia: ${report.preview}`);
	lines.push(`  atual:  ${report.current}`);
	lines.push(`  arquivos conferidos: ${summary.total}`);

	const section = (title, explanation, items, expandDetails) => {
		lines.push("");
		lines.push(
			`${title} (${items.length})${items.length > 0 && explanation ? ` — ${explanation}` : ""}`,
		);
		for (const item of items) {
			for (const line of expandDetails(item)) lines.push(line);
		}
	};
	const withStatus = (item) => [
		`  ${item.path}  (prévia ${getStatus(item.preview)}, atual ${getStatus(item.current)})`,
	];

	section("DIFERENTES", "", report.differencesFound, (item) => {
		const output = [`  ${item.path}`];
		for (const reason of item.reasons ?? []) output.push(`      ${reason}`);
		if (item.firstDifference) {
			const d = item.firstDifference;
			output.push(
				`      primeira diferença na linha ${d.line}${d.column ? `, coluna ${d.column}` : ""}:`,
			);
			const show = (line) =>
				line === null || line === undefined ? "(sem essa linha)" : asCode(line);
			output.push(`        prévia: ${show(d.preview)}`);
			output.push(`        atual:  ${show(d.current)}`);
		}
		for (const obs of item.notes ?? []) output.push(`      obs.: ${obs}`);
		return output;
	});
	section(
		"FALTAM NA PRÉVIA",
		"existem no site atual e não na prévia",
		report.missingInPreview,
		withStatus,
	);
	section(
		"FALTAM NO SITE ATUAL",
		"existem na prévia e não no site atual",
		report.missingInCurrent,
		withStatus,
	);
	section("NÃO DEU PARA CONFERIR", "", report.errors, (item) => {
		const output = [`  ${item.path}`];
		for (const reason of item.reasons ?? []) output.push(`      ${reason}`);
		return output;
	});
	section(
		"AUSENTES NOS DOIS",
		"citados ou listados, mas nenhum dos dois lados tem",
		report.missingInBoth,
		withStatus,
	);
	section("IGUAIS", "", report.matches, (item) => {
		const output = [`  ${item.path}`];
		for (const obs of item.notes ?? []) output.push(`      obs.: ${obs}`);
		return output;
	});

	if (report.warnings.length > 0) {
		lines.push("");
		lines.push("AVISOS");
		for (const warning of report.warnings) lines.push(`  ${warning}`);
	}

	lines.push("");
	const counts = `${summary.matches} iguais, ${summary.differencesFound} diferentes, ${summary.missingInPreview} faltam na prévia, ${summary.missingInCurrent} faltam no site atual, ${summary.errors} sem conferir, ${summary.missingInBoth} ausentes nos dois`;
	const title = {
		match: "TUDO IGUAL",
		different: "HÁ DIFERENÇA",
		incomplete: "CONFERÊNCIA INCOMPLETA",
	}[report.result];
	lines.push(`Resultado: ${title} — ${counts}.`);
	return `${lines.join("\n")}\n`;
}

function number(value, name) {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0)
		throw new UsageError(`Valor inválido para ${name}: "${value}".`);
	return n;
}

async function readListText(path, timeoutMs) {
	if (/^https?:\/\//i.test(path)) {
		const visible = redactCredentials(path);
		let url;
		try {
			url = new URL(path);
		} catch {
			throw new UsageError(`Endereço inválido para a lista: "${visible}".`);
		}
		const authorization = splitCredentials(url);
		try {
			const response = await fetch(url, {
				headers: {
					"user-agent": USER_AGENT,
					...(authorization && { authorization: authorization }),
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new UsageError(
					`Não consegui baixar a lista (${response.status}): ${visible}`,
				);
			}
			const chunks = [];
			let bytes = 0;
			for await (const chunk of response.body ?? []) {
				bytes += chunk.byteLength;
				if (bytes > MAX_LIST_BYTES)
					throw new UsageError(
						`A lista passa de ${MAX_LIST_BYTES / 1024 / 1024} MB: ${visible}`,
					);
				chunks.push(chunk);
			}
			return Buffer.concat(chunks).toString("utf8");
		} catch (error) {
			if (error instanceof UsageError) throw error;
			throw new UsageError(
				`Não consegui baixar a lista (${errorMessage(error, timeoutMs)}): ${visible}`,
			);
		}
	}
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		throw new UsageError(
			`Não consegui ler a lista "${path}": ${error.message}`,
		);
	}
}

export async function run(
	args,
	{ output = process.stdout, errors = process.stderr } = {},
) {
	try {
		let parsed;
		try {
			parsed = parseArgs({
				args: args,
				allowPositionals: true,
				options: {
					list: { type: "string" },
					"no-crawl": { type: "boolean", default: false },
					json: { type: "boolean", default: false },
					"save-json": { type: "string" },
					strict: { type: "boolean", default: false },
					concurrency: { type: "string" },
					timeout: { type: "string" },
					"max-files": { type: "string" },
					help: { type: "boolean", short: "h", default: false },
				},
			});
		} catch (error) {
			throw new UsageError(error.message);
		}
		const { values, positionals: addresses } = parsed;
		if (values.help) {
			output.write(`${HELP}\n`);
			return 0;
		}
		if (addresses.length !== 2) {
			throw new UsageError(
				"Informe dois endereços: primeiro a prévia, depois o site atual.",
			);
		}
		const options = {
			preview: addresses[0],
			current: addresses[1],
			crawl: !values["no-crawl"],
			strict: values.strict,
		};
		const concurrency = number(values.concurrency, "--concurrency");
		const timeout = number(values.timeout, "--timeout");
		const maxFiles = number(values["max-files"], "--max-files");
		if (concurrency !== undefined) options.concurrency = concurrency;
		if (timeout !== undefined)
			options.timeoutMs = Math.max(1, Math.round(timeout * 1000));
		if (options.timeoutMs > MAX_TIMEOUT_MS)
			throw new UsageError(
				`--timeout não pode passar de ${Math.floor(MAX_TIMEOUT_MS / 1000)} segundos.`,
			);
		if (maxFiles !== undefined) options.maxFiles = maxFiles;
		if (values.list !== undefined)
			options.list = readList(
				await readListText(
					values.list,
					options.timeoutMs ?? DEFAULTS.timeoutMs,
				),
			);

		const report = await compare(options);
		const json = `${JSON.stringify(report, null, 2)}\n`;
		output.write(values.json ? json : formatText(report));
		if (values["save-json"] !== undefined) {
			try {
				await writeFile(values["save-json"], json);
			} catch (error) {
				errors.write(
					`Erro: não consegui gravar o JSON em "${values["save-json"]}": ${error.message}\n`,
				);
				return report.exitCode || 2;
			}
		}
		return report.exitCode;
	} catch (error) {
		if (error instanceof UsageError) {
			errors.write(`Erro: ${error.message}\n\n${HELP}\n`);
			return 2;
		}
		errors.write(`Erro inesperado: ${error?.stack ?? error}\n`);
		return 2;
	}
}

async function isDirect() {
	const target = process.argv[1];
	if (target === "-") return true; // Read from stdin
	if (!target) return false;
	try {
		return import.meta.url === pathToFileURL(await realpath(target)).href;
	} catch {
		return false;
	}
}

if (await isDirect()) {
	process.exitCode = await run(process.argv.slice(2));
}
