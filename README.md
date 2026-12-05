# pi-omniroute-provider

OmniRoute provider for [pi](https://pi.dev). One package, no secrets inside: every
developer installs it and enters **their own** gateway URL and API token once.
After that `omniroute` shows up as an extra provider in `/model` and in
`pi --list-models`.

```
/model  →  omniroute   kimi-k2.7-code
                       deepseek-v4.1-flash
                       auto/coding
                       ...
```

## Install

```bash
# from a local checkout
pi install /path/to/pi-omniroute-provider

# from a git repo
pi install git:github.com/<you>/pi-omniroute-provider

# from npm (after publishing)
pi install npm:pi-omniroute-provider
```

## Configure (once per developer)

Inside pi:

```
/omniroute
```

That starts the wizard:

1. **URL** — `10.0.0.5:20128`, `http://gateway.local:20128` or `https://gw.example.com/v1`.
   A missing scheme becomes `http://`, a missing `/v1` is appended.
2. **Token** — your own `sk-...`.

The wizard validates the credentials against `GET /v1/models` **before** saving
anything, so a typo never leaves a half-configured provider. Then it discovers
the catalog and tells you how many models it found.

Equivalent non-interactive options:

| Mechanism | Example |
|---|---|
| CLI flag | `pi --omniroute-base-url 10.0.0.5:20128` |
| Environment | `export OMNIROUTE_BASE_URL=http://10.0.0.5:20128` |
| Environment (token) | `export OMNIROUTE_API_KEY=***` |

## Commands

| Command | What it does |
|---|---|
| `/omniroute` | Wizard the first time, status afterwards |
| `/omniroute setup` | Re-run the wizard (URL + token) |
| `/omniroute set-url <host\|url>` | Change just the endpoint, then sync |
| `/omniroute token` | Replace just the token (validated) |
| `/omniroute sync` | Re-read `/v1/models` from the gateway |
| `/omniroute reset` | Delete endpoint, token and persisted catalog |

## Where the state lives

All under the pi agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR`):

| File | Content | Mode |
|---|---|---|
| `omniroute.json` | `{ "baseUrl": "..." }` | `0600` |
| `auth.json` | `omniroute: { type: "api_key", key: "..." }` — pi's own credential store | `0600` |
| `models.json` | `providers.omniroute` with the discovered catalog | `0644` |

**The token is never written to `models.json`.** That file only holds the model
catalog, so it can be shared, inspected or committed to dotfiles without leaking
credentials.

## How it plugs into pi

1. `pi.registerProvider("omniroute", { baseUrl, api: "openai-completions", authHeader: true, models })`.
2. `refreshModels` performs live discovery from `/v1/models` (pi calls it during
   its own catalog refresh).
3. The discovered catalog is persisted to `models.json`, so the provider and its
   models exist on the next start, **offline**, and in headless runs
   (`pi --list-models`, `pi -p`) where pi does not refresh catalogs over the network.

Resolution order for the endpoint: `--omniroute-base-url` → `OMNIROUTE_BASE_URL` →
`omniroute.json` → `http://127.0.0.1:20128`.
Resolution order for the token: pi credential store (`auth.json`) → `OMNIROUTE_API_KEY`.

## Compatibility notes

- Models are declared with `api: "openai-completions"` and conservative compat
  (`supportsStore: false`, `supportsDeveloperRole: false`, `maxTokensField: "max_tokens"`).
  A gateway that advertises extra OpenAI features can be tuned in `src/index.ts`.
- Context window and max output come from the gateway (`context_length`,
  `context_window`, `max_tokens`, `max_output_tokens`); otherwise 200k / 32k are assumed.
- `reasoning` comes from the gateway when advertised, otherwise from an id heuristic.
- Vision is enabled when the gateway declares it (`input` or
  `architecture.input_modalities`).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `providerNotConfigured` warning at start | Run `/omniroute` |
| Wizard says `HTTP 401 ... AUTH_002` | Wrong token for that gateway |
| Wizard says `ENOTFOUND` / timeout | Wrong host, offline, or not on the VPN/Tailscale net |
| `/omniroute sync` fails but models still list | The persisted catalog is being used; fix the endpoint and sync again |
| `omniroute` missing from `--list-models` | Never configured on this machine (no `models.json` entry yet) |

## Publish / share

```bash
npm publish            # then: pi install npm:pi-omniroute-provider
git push               # then: pi install git:github.com/<you>/pi-omniroute-provider
```

The package contains no URLs, tokens or machine-specific paths.
