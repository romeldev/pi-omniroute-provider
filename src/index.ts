/**
 * OmniRoute provider for pi.
 *
 * One shared package, per-developer credentials: the package ships no URL and no
 * token. Each developer runs `/omniroute setup` once and enters their gateway
 * URL plus their own API token; after that the provider `omniroute` shows up in
 * the model list with the models their gateway exposes.
 *
 * How it plugs into pi
 * --------------------
 * 1. Runtime: `pi.registerProvider("omniroute", {...})` so the provider exists in
 *    the picker, with `refreshModels` doing live discovery from `/v1/models`.
 * 2. Persistence: the discovered catalog is also written to `<agent-dir>/models.json`
 *    (provider entry without any credential), so the provider and its models are
 *    present on the next start, offline, and in headless runs (`pi --list-models`,
 *    `pi -p`) where pi never performs a network catalog refresh.
 *
 * Where things live (all under the pi agent dir, `~/.pi/agent` by default)
 * ----------------------------------------------------------------------
 *   omniroute.json  { baseUrl }                 endpoint, mode 0600
 *   auth.json       { omniroute: {type, key} }  the token, mode 0600 (pi's own store)
 *   models.json     providers.omniroute         persisted catalog, never holds the token
 *
 * Resolution order for the endpoint: --omniroute-base-url > OMNIROUTE_BASE_URL >
 * omniroute.json > built-in default. For the token: pi credential store
 * (auth.json) > OMNIROUTE_API_KEY.
 *
 * Commands
 * --------
 *   /omniroute              status: endpoint, token source, model count, files
 *   /omniroute setup        wizard: ask URL + token, validate, save, sync
 *   /omniroute set-url <u>  change just the endpoint (host:port or URL)
 *   /omniroute token        replace just the token
 *   /omniroute sync         force a catalog refresh from the gateway
 *   /omniroute reset        remove endpoint, token and persisted catalog
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "omniroute";
const PROVIDER_LABEL = "OmniRoute";
const DEFAULT_BASE_URL = "http://127.0.0.1:20128";
const FLAG_NAME = "omniroute-base-url";
const REQUEST_TIMEOUT_MS = 15_000;

/** Conservative defaults for an OpenAI-compatible gateway that is not api.openai.com. */
const PROVIDER_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens",
	supportsUsageInStreaming: true,
} as const;

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_000;

/** Ids that most likely accept thinking/reasoning knobs. Overridden by gateway metadata. */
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

interface OmniConfig {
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

// ─── Small file helpers ──────────────────────────────────────────────────────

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
		// best effort: some filesystems do not support chmod
	}
}

// ─── Endpoint handling ───────────────────────────────────────────────────────

/**
 * "10.0.0.5:20128"          -> "http://10.0.0.5:20128"
 * "https://gw.local/v1/"    -> "https://gw.local/v1"
 */
function normalizeBaseUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("empty endpoint");
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
	const url = new URL(withScheme);
	// Use a local copy: the URL parser turns an emptied path back into "/".
	let pathname = url.pathname.replace(/\/+$/, "");
	if (!/\/v\d+$/i.test(pathname)) pathname = `${pathname}/v1`;
	url.pathname = pathname;
	url.search = "";
	url.hash = "";
	return url.toString().replace(/\/$/, "");
}

/** Base URL without the trailing /v1, the shape users type and we store. */
function serverRoot(baseUrl: string): string {
	return baseUrl.replace(/\/v\d+$/i, "");
}

function readConfig(): OmniConfig {
	const parsed = readJson<OmniConfig>(configPath());
	return parsed && typeof parsed.baseUrl === "string" ? { baseUrl: parsed.baseUrl } : {};
}

function saveConfig(baseUrl: string): void {
	writeSecretJson(configPath(), { baseUrl });
}

function clearConfig(): void {
	const path = configPath();
	if (existsSync(path)) rmSync(path);
}

function resolveBaseUrl(getFlag: (name: string) => boolean | string | undefined): {
	baseUrl: string;
	source: "flag" | "environment" | "omniroute.json" | "default";
} {
	const flag = getFlag(FLAG_NAME);
	if (typeof flag === "string" && flag.trim()) {
		return { baseUrl: normalizeBaseUrl(flag), source: "flag" };
	}
	const env = process.env.OMNIROUTE_BASE_URL || process.env.OMNIROUTE_URL;
	if (env?.trim()) return { baseUrl: normalizeBaseUrl(env), source: "environment" };
	const stored = readConfig().baseUrl;
	if (stored) return { baseUrl: normalizeBaseUrl(stored), source: "omniroute.json" };
	return { baseUrl: normalizeBaseUrl(DEFAULT_BASE_URL), source: "default" };
}

// ─── Token handling ──────────────────────────────────────────────────────────

function storedToken(): string | undefined {
	const auth = readJson<Record<string, { type?: string; key?: string }>>(authPath());
	const entry = auth?.[PROVIDER_ID];
	const key = typeof entry?.key === "string" ? entry.key.trim() : "";
	return key || undefined;
}

function saveToken(token: string): void {
	const path = authPath();
	const auth = readJson<Record<string, unknown>>(path) ?? {};
	auth[PROVIDER_ID] = { type: "api_key", key: token.trim() };
	writeSecretJson(path, auth);
}

function clearToken(): void {
	const path = authPath();
	const auth = readJson<Record<string, unknown>>(path);
	if (!auth || !(PROVIDER_ID in auth)) return;
	delete auth[PROVIDER_ID];
	writeSecretJson(path, auth);
}

type TokenSource = "credential" | "environment" | "auth.json" | "none";

function resolveToken(credential?: { type?: string; key?: string }): {
	token?: string;
	source: TokenSource;
} {
	if (credential?.type === "api_key" && credential.key?.trim()) {
		return { token: credential.key.trim(), source: "credential" };
	}
	const env = process.env.OMNIROUTE_API_KEY;
	if (env?.trim()) return { token: env.trim(), source: "environment" };
	const stored = storedToken();
	if (stored) return { token: stored, source: "auth.json" };
	return { source: "none" };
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
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (token) headers.Authorization = `Bearer ${token}`;

	const response = await fetch(`${baseUrl}/models`, { headers, signal: combined });
	if (!response.ok) {
		let detail = "";
		try {
			detail = (await response.text()).slice(0, 300).replace(/\s+/g, " ");
		} catch {
			// ignore body read failures
		}
		throw new Error(`HTTP ${response.status} from ${baseUrl}/models${detail ? ` — ${detail}` : ""}`);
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
		api: "openai-completions",
		// pi resolves the token from auth.json (or env/models.json) and we send it as a bearer.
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

function dropPersistedCatalog(): void {
	const path = modelsJsonPath();
	const file = readJson<{ providers?: Record<string, unknown> }>(path);
	if (!file?.providers || !(PROVIDER_ID in file.providers)) return;
	delete file.providers[PROVIDER_ID];
	writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerFlag(FLAG_NAME, {
		description: "OmniRoute gateway endpoint (host:port or URL)",
		type: "string",
	});

	const getFlag = (name: string) => pi.getFlag(name);
	const initial = resolveBaseUrl(getFlag);

	// Register eagerly with the persisted catalog so the provider is present even
	// before any network call, and in headless runs.
	pi.registerProvider(PROVIDER_ID, providerConfig(initial.baseUrl, persistedCatalog()));

	async function sync(ctx: any, options: { quiet?: boolean } = {}): Promise<number> {
		const { baseUrl } = resolveBaseUrl(getFlag);
		const { token } = resolveToken();
		const models = await fetchCatalog(baseUrl, token);
		persistCatalog(baseUrl, models);
		// Re-register so the picker reflects the new catalog without a restart.
		pi.registerProvider(PROVIDER_ID, providerConfig(baseUrl, models));
		if (!options.quiet) {
			ctx?.ui?.setStatus?.(PROVIDER_ID, `${models.length} models`);
		}
		return models.length;
	}

	async function promptSetup(ctx: any): Promise<void> {
		const current = resolveBaseUrl(getFlag);
		const urlAnswer = await ctx.ui.input(
			`OmniRoute URL (current: ${serverRoot(current.baseUrl)})`,
			serverRoot(current.baseUrl),
		);
		if (urlAnswer === undefined) return;

		let baseUrl: string;
		try {
			baseUrl = normalizeBaseUrl(urlAnswer || serverRoot(current.baseUrl));
		} catch (error) {
			ctx.ui.notify(`Invalid URL: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		const tokenAnswer = await ctx.ui.input(
			"OmniRoute API token (leave empty to keep the stored one)",
			storedToken() ? "•••••• (stored)" : "sk-...",
		);
		if (tokenAnswer === undefined) return;
		const token = tokenAnswer.trim() || storedToken() || process.env.OMNIROUTE_API_KEY;
		if (!token) {
			ctx.ui.notify("A token is required: nothing was saved.", "error");
			return;
		}

		let models: CatalogModel[];
		try {
			models = await fetchCatalog(baseUrl, token);
		} catch (error) {
			ctx.ui.notify(
				`Could not reach the gateway, nothing saved: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return;
		}

		saveConfig(baseUrl);
		saveToken(token);
		persistCatalog(baseUrl, models);
		pi.registerProvider(PROVIDER_ID, providerConfig(baseUrl, models));
		ctx.ui.notify(`${PROVIDER_LABEL} ready: ${models.length} models from ${baseUrl}`, "info");
	}

	pi.on("session_start", async (_event: any, ctx: any) => {
		ctx?.ui?.setStatus?.(PROVIDER_ID, undefined);
		const { source } = resolveBaseUrl(getFlag);
		const configured = source !== "default" || readConfig().baseUrl !== undefined || storedToken() !== undefined;
		if (!configured) {
			if (ctx?.hasUI && ctx.mode === "tui") {
				ctx.ui.notify(`${PROVIDER_LABEL} is not configured yet. Run /omniroute setup.`, "warning");
			}
			return;
		}
		if (ctx?.mode === "print" || ctx?.mode === "json") return;
		try {
			const count = await sync(ctx, { quiet: true });
			ctx?.ui?.setStatus?.(PROVIDER_ID, `${count} models`);
		} catch (error) {
			ctx?.ui?.setStatus?.(PROVIDER_ID, "unreachable");
			if (ctx?.hasUI) {
				ctx.ui.notify(
					`${PROVIDER_LABEL} unreachable. Run /omniroute sync after fixing the endpoint or token.`,
					"warning",
				);
			}
		}
	});

	pi.registerCommand("omniroute", {
		description: "OmniRoute: setup | set-url <url> | token | sync | reset | status",
		getArgumentCompletions: (prefix: string) => {
			const items = ["setup", "set-url", "token", "sync", "reset", "status"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, ctx: any) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const configured = readConfig().baseUrl !== undefined || storedToken() !== undefined;
			// Bare /omniroute is the friendly entry point: it starts the wizard the
			// first time and shows status once the provider is configured.
			const action = parts[0] ?? (configured ? "status" : "setup");

			if (action === "setup") {
				await promptSetup(ctx);
				return;
			}

			if (action === "set-url") {
				const raw = parts.slice(1).join(" ");
				if (!raw) {
					ctx.ui.notify("Usage: /omniroute set-url <host:port|url>", "warning");
					return;
				}
				let baseUrl: string;
				try {
					baseUrl = normalizeBaseUrl(raw);
				} catch (error) {
					ctx.ui.notify(`Invalid URL: ${error instanceof Error ? error.message : String(error)}`, "error");
					return;
				}
				saveConfig(baseUrl);
				ctx.ui.notify(`Endpoint saved: ${baseUrl}`, "info");
				try {
					const count = await sync(ctx);
					ctx.ui.notify(`${PROVIDER_LABEL}: ${count} models`, "info");
				} catch (error) {
					ctx.ui.notify(`Saved, but sync failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
				}
				return;
			}

			if (action === "token") {
				const answer = await ctx.ui.input("OmniRoute API token", "sk-...");
				if (answer === undefined) return;
				const token = answer.trim();
				if (!token) {
					ctx.ui.notify("Empty token: nothing saved.", "warning");
					return;
				}
				const { baseUrl } = resolveBaseUrl(getFlag);
				try {
					const models = await fetchCatalog(baseUrl, token);
					saveToken(token);
					persistCatalog(baseUrl, models);
					pi.registerProvider(PROVIDER_ID, providerConfig(baseUrl, models));
					ctx.ui.notify(`Token saved. ${models.length} models from ${baseUrl}`, "info");
				} catch (error) {
					ctx.ui.notify(`Token rejected, nothing saved: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}

			if (action === "sync") {
				try {
					const count = await sync(ctx);
					ctx.ui.notify(`${PROVIDER_LABEL}: ${count} models`, count > 0 ? "info" : "warning");
				} catch (error) {
					ctx.ui.notify(`Sync failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}

			if (action === "reset") {
				const confirmed = await ctx.ui.confirm(
					`Reset ${PROVIDER_LABEL}?`,
					"This removes the saved endpoint, the stored token and the persisted model catalog.",
				);
				if (!confirmed) return;
				clearConfig();
				clearToken();
				dropPersistedCatalog();
				pi.registerProvider(PROVIDER_ID, providerConfig(resolveBaseUrl(getFlag).baseUrl, []));
				ctx.ui.setStatus(PROVIDER_ID, undefined);
				ctx.ui.notify(`${PROVIDER_LABEL} reset. Run /omniroute setup to configure it again.`, "info");
				return;
			}

			// status
			const { baseUrl, source } = resolveBaseUrl(getFlag);
			const { source: tokenSource } = resolveToken();
			const available = ctx.modelRegistry
				.getAvailable()
				.filter((model: { provider?: string }) => model.provider === PROVIDER_ID);
			const persisted = persistedCatalog().length;
			const lines = [
				`provider:  ${PROVIDER_ID} (${PROVIDER_LABEL})`,
				`endpoint:  ${baseUrl}`,
				`source:    ${source}`,
				`token:     ${tokenSource === "none" ? "missing — run /omniroute setup" : tokenSource}`,
				`models:    ${available.length} available / ${persisted} persisted`,
				`config:    ${configPath()}`,
				`catalog:   ${modelsJsonPath()}`,
				"",
				"/omniroute setup        configure endpoint + token",
				"/omniroute set-url <u>  change endpoint only",
				"/omniroute token        replace the token",
				"/omniroute sync         refresh models now",
				"/omniroute reset        remove everything this provider stored",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
