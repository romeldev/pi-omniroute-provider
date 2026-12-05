/**
 * OmniRoute provider for pi — an API-key provider, configured from /login.
 *
 * The extension registers OmniRoute as a native pi provider with `auth.apiKey`,
 * so it is listed under **Sign in with an API key** in `/login`. Selecting it
 * asks two things:
 *
 *   1. where the gateway runs — the local one (http://localhost:20128) or a
 *      remote instance you type (host:port, http://…, https://…/v1);
 *   2. your own API token (sk-…).
 *
 * Both are validated against GET /v1/models before anything is written. The
 * credential is stored by pi as any other API key; the endpoint is stored next
 * to it so models resolve after a restart. The discovered catalog is persisted
 * to models.json, so the provider also works offline and in headless runs.
 *
 * Files (under the pi agent dir, `~/.pi/agent` by default)
 * -------------------------------------------------------
 *   omniroute.json  { baseUrl }                                    mode 0600
 *   auth.json       { omniroute: { type: "api_key", key, env } }   mode 0600 (pi's store)
 *   models.json     providers.omniroute                            catalog, never the token
 *
 * Endpoint precedence: --omniroute-base-url > OMNIROUTE_BASE_URL > credential
 * env > omniroute.json > http://localhost:20128.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "omniroute";
const PROVIDER_LABEL = "OmniRoute";
const DEFAULT_BASE_URL = "http://localhost:20128";
const FLAG_NAME = "omniroute-base-url";
const BASE_URL_ENV_KEY = "OMNIROUTE_BASE_URL";
const REQUEST_TIMEOUT_MS = 15_000;

/** Conservative compat for an OpenAI-compatible gateway that is not api.openai.com. */
const MODEL_COMPAT = {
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
	key?: string;
	env?: Record<string, string>;
}

// ─── Paths ───────────────────────────────────────────────────────────────────

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

const configPath = () => join(agentDir(), "omniroute.json");
const authPath = () => join(agentDir(), "auth.json");
const modelsJsonPath = () => join(agentDir(), "models.json");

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

function saveBaseUrl(baseUrl: string): void {
	writeSecretJson(configPath(), { baseUrl });
}

function storedBaseUrl(): string | undefined {
	const config = readJson<{ baseUrl?: unknown }>(configPath());
	if (typeof config?.baseUrl === "string" && config.baseUrl.trim()) return config.baseUrl;
	const env = readJson<Record<string, StoredCredential>>(authPath())?.[PROVIDER_ID]?.env;
	const fromCredential = env?.[BASE_URL_ENV_KEY];
	return typeof fromCredential === "string" && fromCredential.trim() ? fromCredential : undefined;
}

function resolveBaseUrl(getFlag: (name: string) => boolean | string | undefined): string {
	const flag = getFlag(FLAG_NAME);
	if (typeof flag === "string" && flag.trim()) return normalizeBaseUrl(flag);
	const env = process.env.OMNIROUTE_BASE_URL || process.env.OMNIROUTE_URL;
	if (env?.trim()) return normalizeBaseUrl(env);
	const stored = storedBaseUrl();
	if (stored) return normalizeBaseUrl(stored);
	return normalizeBaseUrl(DEFAULT_BASE_URL);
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

// ─── Model definitions + persistence ─────────────────────────────────────────

/** pi model definitions for the gateway catalog. */
function toModelDefinitions(baseUrl: string, models: CatalogModel[]) {
	return models.map((model) => ({
		type: "chat" as const,
		api: "openai-completions" as const,
		// Native providers must stamp the provider id on every model: pi's model
		// selector sorts rows by `model.provider`, and an undefined one crashes it.
		provider: PROVIDER_ID,
		baseUrl,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		input: model.input,
		cost: model.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		compat: MODEL_COMPAT,
	}));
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

function storedToken(): string | undefined {
	const key = readJson<Record<string, StoredCredential>>(authPath())?.[PROVIDER_ID]?.key;
	return typeof key === "string" && key.trim() ? key.trim() : undefined;
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerFlag(FLAG_NAME, {
		description: "OmniRoute gateway endpoint (host:port or URL)",
		type: "string",
	});

	const getFlag = (name: string) => pi.getFlag(name);

	function buildProvider(baseUrl: string, models: CatalogModel[]) {
		return createProvider({
			id: PROVIDER_ID,
			name: PROVIDER_LABEL,
			baseUrl,
			auth: {
				apiKey: {
					name: `${PROVIDER_LABEL} API token`,
					// This is the flow behind /login → "Sign in with an API key".
					async login(interaction: any) {
						interaction.notify?.({
							type: "info",
							message: `${PROVIDER_LABEL}: choose where the gateway runs`,
						});

						const choice = await interaction.prompt({
							type: "select",
							message: `${PROVIDER_LABEL} endpoint`,
							options: [
								{ id: "local", label: `Local gateway — ${serverRoot(baseUrl)}` },
								{ id: "custom", label: "Remote / custom endpoint" },
							],
						});
						if (choice === undefined) throw new Error("login cancelled");

						let endpoint = baseUrl;
						if (choice === "custom") {
							const answer = await interaction.prompt({
								type: "text",
								message: "OmniRoute endpoint (host:port or full URL)",
								placeholder: "10.0.0.5:20128",
							});
							try {
								endpoint = normalizeBaseUrl(answer ?? "");
							} catch {
								throw new Error("invalid endpoint: use host:port or a full http(s) URL");
							}
						}

						const token = (
							await interaction.prompt({
								type: "secret",
								message: `API token for ${serverRoot(endpoint)}`,
								placeholder: "sk-...",
							})
						)?.trim();
						if (!token) throw new Error("a token is required");

						interaction.notify?.({ type: "info", message: `${PROVIDER_LABEL}: checking ${serverRoot(endpoint)}` });
						const models = await fetchCatalog(endpoint, token);

						saveBaseUrl(endpoint);
						persistCatalog(endpoint, models);
						// Re-register so this session already sees the models and endpoint.
						pi.registerProvider(buildProvider(endpoint, models));

						return {
							type: "api_key" as const,
							key: token,
							env: { [BASE_URL_ENV_KEY]: endpoint },
						};
					},
					async resolve({ credential }: any) {
						const key = credential?.key?.trim() || process.env.OMNIROUTE_API_KEY?.trim();
						if (!key) return undefined;
						const envEndpoint = credential?.env?.[BASE_URL_ENV_KEY];
						const endpoint =
							typeof envEndpoint === "string" && envEndpoint.trim()
								? normalizeBaseUrl(envEndpoint)
								: resolveBaseUrl(getFlag);
						return {
							auth: { apiKey: key, baseUrl: endpoint },
							source: credential?.key ? "stored token" : "OMNIROUTE_API_KEY",
						};
					},
				},
			},
			models: toModelDefinitions(baseUrl, models),
			// Live discovery from the gateway during pi's catalog refresh.
			async fetchModels(context: any) {
				const endpoint = resolveBaseUrl(getFlag);
				const stored = persistedCatalog();
				if (!context.allowNetwork) return toModelDefinitions(endpoint, stored);

				const token =
					context.credential?.key?.trim() ||
					process.env.OMNIROUTE_API_KEY?.trim() ||
					storedToken();
				if (!token) return toModelDefinitions(endpoint, stored);

				try {
					const models = await fetchCatalog(endpoint, token, context.signal);
					persistCatalog(endpoint, models);
					return toModelDefinitions(endpoint, models);
				} catch {
					// Unreachable or rejected: keep the previous catalog.
					return toModelDefinitions(endpoint, stored);
				}
			},
			api: openAICompletionsApi(),
		});
	}

	pi.registerProvider(buildProvider(resolveBaseUrl(getFlag), persistedCatalog()));
}
