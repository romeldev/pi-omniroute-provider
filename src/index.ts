/**
 * OmniRoute provider for pi — configured through pi's own login flow.
 *
 * There is no custom command: the provider registers an OAuth-style login method,
 * so it appears under `/login` as **OmniRoute**. Choosing it asks two things:
 *
 *   1. the endpoint — the local gateway (http://localhost:20128) or any remote
 *      instance you type (host:port, http://…, https://…/v1);
 *   2. your own API token (sk-…).
 *
 * Credentials are validated against GET /v1/models before anything is written,
 * then pi stores them in its own credential store and the discovered catalog is
 * persisted to models.json so the provider works offline and in headless runs.
 *
 * Files (under the pi agent dir, `~/.pi/agent` by default)
 * -------------------------------------------------------
 *   omniroute.json  { baseUrl }                          mode 0600
 *   auth.json       { omniroute: { type: "oauth", … } }  mode 0600 (pi's store)
 *   models.json     providers.omniroute                  catalog, never the token
 *
 * Endpoint precedence: --omniroute-base-url > OMNIROUTE_BASE_URL > omniroute.json
 * > http://localhost:20128. The login flow writes the chosen endpoint to
 * omniroute.json; flags and env stay available for CI and throwaway runs.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "omniroute";
const PROVIDER_LABEL = "OmniRoute";
const DEFAULT_BASE_URL = "http://localhost:20128";
const FLAG_NAME = "omniroute-base-url";
const REQUEST_TIMEOUT_MS = 15_000;
/** The token is a static API key, so the stored "session" never really expires. */
const CREDENTIAL_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** Conservative defaults for an OpenAI-compatible gateway that is not api.openai.com. */
const PROVIDER_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens",
	supportsUsageInStreaming: true,
} as const;

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_000;

/** Ids that most likely accept thinking/reasoning knobs. Gateway metadata wins when present. */
const REASONING_HINT = /(think|reason|kimi|deepseek|glm|qwen3|minimax|gpt-5|sonnet|opus|gemini-[34]|^o[134])/i;

type InputKind = "text" | "image";

interface RemoteModel {
	id?: unknown;
	name?: unknown;
	context_length?: unknown;
	context_window?: unknown;
	max_tokens?: unknown;
	max_output_tokens?: unknown;
	reasoning?: unknown;
	input?: unknown;
	architecture?: { input_modalities?: unknown };
}

interface CatalogModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: InputKind[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

interface StoredCredential {
	type?: string;
	/** api_key shape */
	key?: string;
	/** oauth shape */
	access?: string;
	baseUrl?: string;
}

// ─── Paths ───────────────────────────────────────────────────────────────────

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function configPath(): string {
	return join(agentDir(), "omniroute.json");
}

function authPath(): string {
	return join(agentDir(), "auth.json");
}

function modelsJsonPath(): string {
	return join(agentDir(), "models.json");
}

// ─── File helpers ────────────────────────────────────────────────────────────

function readJson<T>(path: string): T | undefined {
	try {
		if (!existsSync(path)) return undefined;
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function writeSecretJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// best effort: not every filesystem supports chmod
	}
}

// ─── Endpoint ────────────────────────────────────────────────────────────────

/**
 * "10.0.0.5:20128"       -> "http://10.0.0.5:20128/v1"
 * "https://gw.local/v1/" -> "https://gw.local/v1"
 */
function normalizeBaseUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("empty endpoint");
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
	const url = new URL(withScheme);
	// Local copy: the URL parser normalizes an emptied path back to "/".
	let pathname = url.pathname.replace(/\/+$/, "");
	if (!/\/v\d+$/i.test(pathname)) pathname = `${pathname}/v1`;
	url.pathname = pathname;
	url.search = "";
	url.hash = "";
	return url.toString().replace(/\/$/, "");
}

/** The shape users type: no /v1 suffix. */
function serverRoot(baseUrl: string): string {
	return baseUrl.replace(/\/v\d+$/i, "");
}

function storedBaseUrl(): string | undefined {
	const config = readJson<{ baseUrl?: unknown }>(configPath());
	if (typeof config?.baseUrl === "string" && config.baseUrl.trim()) return config.baseUrl;
	const credential = readJson<Record<string, StoredCredential>>(authPath())?.[PROVIDER_ID];
	if (typeof credential?.baseUrl === "string" && credential.baseUrl.trim()) return credential.baseUrl;
	return undefined;
}

function resolveBaseUrl(getFlag: (name: string) => boolean | string | undefined): {
	baseUrl: string;
	source: "flag" | "environment" | "stored" | "default";
} {
	const flag = getFlag(FLAG_NAME);
	if (typeof flag === "string" && flag.trim()) return { baseUrl: normalizeBaseUrl(flag), source: "flag" };
	const env = process.env.OMNIROUTE_BASE_URL || process.env.OMNIROUTE_URL;
	if (env?.trim()) return { baseUrl: normalizeBaseUrl(env), source: "environment" };
	const stored = storedBaseUrl();
	if (stored) return { baseUrl: normalizeBaseUrl(stored), source: "stored" };
	return { baseUrl: normalizeBaseUrl(DEFAULT_BASE_URL), source: "default" };
}

function saveBaseUrl(baseUrl: string): void {
	writeSecretJson(configPath(), { baseUrl });
}

// ─── Credentials ─────────────────────────────────────────────────────────────

function storedToken(): string | undefined {
	const credential = readJson<Record<string, StoredCredential>>(authPath())?.[PROVIDER_ID];
	const raw = credential?.key ?? credential?.access;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Token used outside the login flow (startup sync): credential store, then env. */
function resolveToken(credential?: StoredCredential): string | undefined {
	const fromCredential = credential?.type === "oauth" ? credential.access : credential?.key;
	if (typeof fromCredential === "string" && fromCredential.trim()) return fromCredential.trim();
	const env = process.env.OMNIROUTE_API_KEY;
	if (env?.trim()) return env.trim();
	return storedToken();
}

// ─── Gateway discovery ───────────────────────────────────────────────────────

function pickNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	}
	return undefined;
}

function pickInput(model: RemoteModel): InputKind[] {
	const declared = Array.isArray(model.input)
		? model.input
		: Array.isArray(model.architecture?.input_modalities)
			? model.architecture?.input_modalities
			: undefined;
	if (!declared) return ["text"];
	const kinds = declared.filter((kind): kind is InputKind => kind === "text" || kind === "image");
	return kinds.includes("text") ? kinds : ["text", ...kinds];
}

function normalizeModel(model: RemoteModel): CatalogModel | undefined {
	const id = typeof model.id === "string" ? model.id.trim() : "";
	if (!id) return undefined;
	const reasoningFlag = typeof model.reasoning === "boolean" ? model.reasoning : undefined;
	return {
		id,
		name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : id,
		reasoning: reasoningFlag ?? REASONING_HINT.test(id),
		input: pickInput(model),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: pickNumber(model.context_length, model.context_window) ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: pickNumber(model.max_tokens, model.max_output_tokens) ?? DEFAULT_MAX_TOKENS,
	};
}

async function fetchCatalog(baseUrl: string, token: string | undefined, signal?: AbortSignal): Promise<CatalogModel[]> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const combined = signal && !signal.aborted ? AbortSignal.any([signal, timeout]) : timeout;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (token) headers.Authorization = `Bearer ${token}`;

	const response = await fetch(`${baseUrl}/models`, { headers, signal: combined });
	if (!response.ok) {
		let detail = "";
		try {
			detail = (await response.text()).slice(0, 200).replace(/\s+/g, " ");
		} catch {
			// ignore unreadable bodies
		}
		throw new Error(
			response.status === 401
				? `the token was rejected by ${baseUrl} (401)`
				: `HTTP ${response.status} from ${baseUrl}/models${detail ? ` — ${detail}` : ""}`,
		);
	}
	const payload = (await response.json()) as { data?: RemoteModel[]; models?: RemoteModel[] };
	const remote = payload.data ?? payload.models ?? [];
	if (!Array.isArray(remote)) throw new Error(`${baseUrl}/models returned an unexpected payload`);
	return remote.map(normalizeModel).filter((model): model is CatalogModel => model !== undefined);
}

// ─── Provider shape + persistence ────────────────────────────────────────────

function providerConfig(baseUrl: string, models: CatalogModel[]) {
	return {
		name: PROVIDER_LABEL,
		baseUrl,
		api: "openai-completions" as const,
		// pi resolves the token from the credential store and we send it as a bearer.
		authHeader: true,
		compat: PROVIDER_COMPAT,
		models,
	};
}

/** Persisted catalog: the token is deliberately never written here. */
function persistCatalog(baseUrl: string, models: CatalogModel[]): void {
	const path = modelsJsonPath();
	const file = readJson<{ providers?: Record<string, unknown> }>(path) ?? {};
	if (!file.providers) file.providers = {};
	file.providers[PROVIDER_ID] = {
		name: PROVIDER_LABEL,
		baseUrl,
		api: "openai-completions",
		authHeader: true,
		compat: PROVIDER_COMPAT,
		models,
	};
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

function persistedCatalog(): CatalogModel[] {
	const file = readJson<{ providers?: Record<string, { models?: CatalogModel[] }> }>(modelsJsonPath());
	const models = file?.providers?.[PROVIDER_ID]?.models;
	return Array.isArray(models) ? models : [];
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerFlag(FLAG_NAME, {
		description: "OmniRoute gateway endpoint (host:port or URL)",
		type: "string",
	});

	const getFlag = (name: string) => pi.getFlag(name);
	const initial = resolveBaseUrl(getFlag);

	/** Persist the catalog and refresh what pi shows, without needing a restart. */
	function applyCatalog(baseUrl: string, models: CatalogModel[]): void {
		persistCatalog(baseUrl, models);
		pi.registerProvider(PROVIDER_ID, providerConfig(baseUrl, models));
	}

	pi.registerProvider(PROVIDER_ID, {
		...providerConfig(initial.baseUrl, persistedCatalog()),
		// This is what makes "OmniRoute" show up in /login.
		oauth: {
			name: PROVIDER_LABEL,
			// Read by the interactive login UI to label the entry.
			loginLabel: "Sign in with an API token",
			async login(callbacks: any) {
				callbacks.onProgress?.(`${PROVIDER_LABEL}: choose where the gateway runs`);

				const choice = await callbacks.onSelect({
					message: `${PROVIDER_LABEL} endpoint`,
					options: [
						{ id: "local", label: `Local gateway — ${serverRoot(initial.baseUrl)}` },
						{ id: "custom", label: "Remote / custom endpoint" },
					],
				});
				if (choice === undefined) throw new Error("login cancelled");

				let baseUrl = initial.baseUrl;
				if (choice === "custom") {
					const answer = await callbacks.onPrompt({
						message: "OmniRoute endpoint (host:port or full URL)",
						placeholder: "10.0.0.5:20128",
					});
					try {
						baseUrl = normalizeBaseUrl(answer ?? "");
					} catch {
						throw new Error("invalid endpoint: use host:port or a full http(s) URL");
					}
				}

				const token = (
					await callbacks.onPrompt({
						message: `API token for ${serverRoot(baseUrl)}`,
						placeholder: "sk-...",
					})
				)?.trim();
				if (!token) throw new Error("a token is required");

				callbacks.onProgress?.(`${PROVIDER_LABEL}: checking ${serverRoot(baseUrl)}`);
				const models = await fetchCatalog(baseUrl, token);

				saveBaseUrl(baseUrl);
				applyCatalog(baseUrl, models);
				callbacks.onProgress?.(`${PROVIDER_LABEL}: ${models.length} models`);

				return {
					refresh: token,
					access: token,
					expires: Date.now() + CREDENTIAL_TTL_MS,
					baseUrl,
				};
			},
			async refreshToken(credentials: any) {
				// The token is a static API key: keep it and push the expiry out.
				return { ...credentials, expires: Date.now() + CREDENTIAL_TTL_MS };
			},
			getApiKey(credentials: any) {
				return typeof credentials?.access === "string" ? credentials.access : "";
			},
		},
		async refreshModels(context: any) {
			const { baseUrl } = resolveBaseUrl(getFlag);
			const stored = persistedCatalog();

			// Offline / cache-only phase: reuse what we already discovered.
			if (!context.allowNetwork) return stored;

			const token = resolveToken(context.credential);
			if (!token) return stored;

			try {
				const models = await fetchCatalog(baseUrl, token, context.signal);
				persistCatalog(baseUrl, models);
				return models;
			} catch {
				// Unreachable or rejected: keep the previous catalog.
				return stored;
			}
		},
	});

	// Keep the catalog fresh across restarts (silent, no prompts).
	pi.on("session_start", async (_event: any, ctx: any) => {
		if (ctx?.mode === "print" || ctx?.mode === "json") return;
		const token = resolveToken();
		if (!token) return;
		const { baseUrl } = resolveBaseUrl(getFlag);
		try {
			const models = await fetchCatalog(baseUrl, token);
			applyCatalog(baseUrl, models);
			ctx?.ui?.setStatus?.(PROVIDER_ID, `${models.length} models`);
		} catch {
			ctx?.ui?.setStatus?.(PROVIDER_ID, "unreachable");
		}
	});
}
