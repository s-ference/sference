# @sference/opencode

[sference](https://sference.com) as a first-class provider plugin for [OpenCode](https://opencode.ai): the full live model catalog — chat and System One decision models — straight from `/v1/models`.

## Install

```bash
opencode plugin add @sference/opencode
```

Then sign in with SSO (or paste an API key):

```bash
opencode auth login sference
```

You can also run `/connect` inside the OpenCode TUI and pick **sference**, or set `SFERENCE_API_KEY` in the environment. Single sign-on runs the browser device flow and gives OpenCode its own rotating credential.

If you use the [sference CLI](https://pypi.org/project/sference-cli/), none of this is manual: `sference launch opencode` installs the plugin if it is missing and launches OpenCode on sference.

## What it adds

- **A `sference` provider** with the live catalog: new models appear without plugin updates, persisted in OpenCode plugin storage for instant, offline-safe startup, and `max_queue_wait_s` is tuned per request.
- **Short chat IDs** — use `sference/glm-5.3` or `sference/deepseek-v4.1-flash-1214`. Names are lowercase and omit the lab unless two models share a name. API requests still use the full catalog ID.
- **Thinking effort variants** — select `#none`, `#low`, `#medium`, `#high`, `#xhigh`, or `#max` (for example `sference/deepseek-v4.1-flash-1214#high`). Models that always reason (such as GLM-5.3 and its aliases) omit `#none` so requests never 400.
- **System One decision models** (`sference/Cloudflare/clef` and friends) registered with OpenCode's native System One adapter (`/v1/systemone`, inline images in root `images`).
- **Service tiers** — pick the plain chat model for realtime, `-flex` for discounted tokens (up to 30 min queue wait with HTTP timeouts disabled), or `-priority` for faster scheduling at a premium (requires organization access). Each variant is priced at the per-tier rates `GET /v1/models` publishes for the model, including its off-peak rates inside the off-peak window. A model the catalog publishes no tier prices for gets no tier variants.
- **SSO, API key, and env auth** — `opencode auth login sference` runs the RFC 8628 device flow with automatic rotating-token refresh, alongside API key entry and `SFERENCE_API_KEY`.
- **`/sference-refresh`** — re-fetch the catalog on demand.
- **`Retry-After` handling** — respects server `Retry-After` / `Retry-After-Ms` headers on 429 and 503 responses inside OpenCode's retry loop.

## Running on Flex

Pick any chat model ending in `-flex`, for example `sference/glm-5.3-flex`. Selecting it sends `model: "zai-org/GLM-5.3"` and `service_tier: "flex"` to sference.

The [Flex wait budget](https://sference.com/docs/pricing) is **up to 30 minutes per request, best effort**. Leave `SFERENCE_MAX_QUEUE_WAIT_S` unset so Flex omits the usual 300-second queue limit and streams keepalives while queued.

## Configuration

The plugin reads the same environment variables as the CLI and `@sference/pi`:

| Variable | Purpose |
|----------|---------|
| `SFERENCE_API_KEY` | API key used when no stored OpenCode credential is active |
| `SFERENCE_BASE_URL` | API base URL (default `https://api.sference.com`; `/v1` appended if missing). Can also be set via plugin `options.baseURL` in `opencode.json`. |
| `SFERENCE_MAX_QUEUE_WAIT_S` | Explicit queue wait cap in seconds (clamped 5–300; overrides the Flex unbounded default) |
| `SFERENCE_CATALOG_TIMEOUT_S` | Timeout for `GET /v1/models` in seconds (default 10) |
| `OPENCODE_OFFLINE` | Skip background `/v1/models` refresh on startup |

## Requirements

- OpenCode ≥ 2.0
- Node.js ≥ 22.19 (for running tests locally)
- A sference account — sign up at [sference.com](https://sference.com)

## Development

The source lives in the [sference repository](https://github.com/s-ference/sference) under `cli/sference_cli/opencode_extension`.

```bash
npm install
npm test          # node --test
npm run typecheck # tsc --noEmit
```

To try local changes in OpenCode without publishing, add the directory path to `"plugins"` in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["./cli/sference_cli/opencode_extension"]
}
```

## Versioning

`@sference/opencode` is released in lockstep with the sference CLI: version `X.Y.Z` of the package ships the same plugin code as CLI `X.Y.Z`. The CLI installs the package unpinned, so `opencode plugin update` can move the plugin forward independently.

## License

Apache-2.0
