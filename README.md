# pi-omniroute-provider

OmniRoute provider for [pi](https://pi.dev), configured through **pi's own login flow**.
No custom commands: the package registers OmniRoute as an API-key provider, so it
appears under **Sign in with an API key** in `/login`, and each developer enters
their own endpoint and token there.

```
/login  →  Sign in with an API key  →  OmniRoute • not configured
             │
             ├─ OmniRoute endpoint
             │    → Local gateway — http://localhost:20128
             │      Remote / custom endpoint   → 10.0.0.5:20128
             │
             └─ API token for http://10.0.0.5:20128   → sk-…
                                     ↓
                        saved · catalog discovered
                                     ↓
/model  →  omniroute   kimi-k2.7-code
                       deepseek-v4.1-flash
                       …
```

## Install

```bash
# from a git repo
pi install git:github.com/<you>/pi-omniroute-provider

# from npm (after publishing)
pi install npm:pi-omniroute-provider

# from a local checkout
pi install /path/to/pi-omniroute-provider
```

## Configure (once per developer)

Inside pi:

1. `/login`
2. **Sign in with an API key**
3. **OmniRoute**
4. **Endpoint** — pick the local gateway (`http://localhost:20128`) or
   *Remote / custom endpoint* and type yours: `10.0.0.5:20128`,
   `http://gateway.local:20128`, `https://gw.example.com/v1`.
   A missing scheme becomes `http://`; a missing `/v1` is appended.
5. **API token** — your own `sk-…`.

The token is validated against `GET /v1/models` **before anything is written**, so a
typo never leaves a half-configured provider. On success pi prints how many models
were found and stores the credential in its own credential store.

Then `/model` → provider `omniroute`.

Re-running `/login` → OmniRoute replaces both endpoint and token. `/logout` removes
the credential.

## Non-interactive options (CI, throwaway runs)

| Mechanism | Example |
|---|---|
| CLI flag | `pi --omniroute-base-url 10.0.0.5:20128` |
| Environment | `export OMNIROUTE_BASE_URL=http://10.0.0.5:20128` |
| Environment (token) | `export OMNIROUTE_API_KEY=***` |

Endpoint precedence: `--omniroute-base-url` → `OMNIROUTE_BASE_URL` → `omniroute.json`
→ `http://localhost:20128`.
Token resolution: pi credential store → `OMNIROUTE_API_KEY`.

## Where the state lives

All under the pi agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR`):

| File | Content | Mode |
|---|---|---|
| `omniroute.json` | `{ "baseUrl": "…" }` | `0600` |
| `auth.json` | `omniroute: { type: "api_key", key, env: { OMNIROUTE_BASE_URL } }` — pi's own store | `0600` |
| `models.json` | `providers.omniroute` with the discovered catalog | `0644` |

**The token is never written to `models.json`.** That file only holds the model
catalog, so it can be inspected, shared or committed to dotfiles without leaking
credentials.

## How it works

1. Registers a native pi provider (`createProvider`) with `auth.apiKey`, which is what
   lists `OmniRoute` under **Sign in with an API key** and gives it the endpoint +
   token prompts.
2. `fetchModels` performs live discovery from `/v1/models` during pi's catalog refresh.
3. The discovered catalog is persisted to `models.json`, so the provider and its models
   exist on the next start, **offline**, and in headless runs (`pi --list-models`, `pi -p`)
   where pi does not refresh catalogs over the network.

## Compatibility notes

- Models are declared with `api: "openai-completions"` and conservative compat
  (`supportsStore: false`, `supportsDeveloperRole: false`, `maxTokensField: "max_tokens"`).
- Context window and max output come from the gateway (`context_length`,
  `context_window`, `max_tokens`, `max_output_tokens`); otherwise 200k / 32k are assumed.
- `reasoning` comes from the gateway when advertised, otherwise from an id heuristic.
- Vision is enabled when the gateway declares it (`input` or `architecture.input_modalities`).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `OmniRoute • not configured` in `/login` | Normal until you complete the flow |
| Login fails with `the token was rejected … (401)` | Wrong token for that gateway; nothing was saved |
| Login hangs / `ENOTFOUND` | Wrong host, gateway down, or not on the VPN/Tailscale network |
| `Logged in to OmniRoute, but no default model is configured` | pi has no default for new providers — pick one with `/model` |
| `omniroute` missing from `--list-models` | Never logged in on this machine (no `models.json` entry yet) |

## Publish / share

```bash
npm publish            # then: pi install npm:pi-omniroute-provider
git push               # then: pi install git:github.com/<you>/pi-omniroute-provider
```

The package contains no URLs, tokens or machine-specific paths.
