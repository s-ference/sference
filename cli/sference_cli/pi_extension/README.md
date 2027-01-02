# @sference/pi

[sference](https://sference.com) as a first-class provider for the [pi coding agent](https://pi.dev): the full live model catalog — chat and System One decision models — straight from `/v1/models`.

## Install

```bash
pi install npm:@sference/pi
```

Then sign in inside pi:

```
/login sference
```

Single sign-on runs in the browser and gives pi its own rotating credential. Alternatively set `SFERENCE_API_KEY` in the environment. After signing in, pick sference models with `/model` (or scope the picker with `pi --models 'sference/**'`).

If you use the [sference CLI](https://pypi.org/project/sference-cli/), none of this is manual: `sference launch pi` installs the package if it is missing and retires the pre-npm local copy.

## What it adds

- **A `sference` provider** with the live catalog: new models appear without extension updates, and `max_queue_wait_s` is tuned per request.
- **Short chat IDs** — use `glm-5.3` in the picker or `sference/glm-5.3` in Pi settings. Names are lowercase and omit the lab unless two models share a name. API requests still use the full catalog ID.
- **System One decision models** (`sference/Cloudflare/clef` and friends) registered as classifiers, so pi's `codemode` `models.classify()` answers structured decisions with them.
- **Service tiers in `/model`** (pi 1.9+) — pick the plain chat model for realtime, `-flex` for discounted tokens, or `-priority` for faster scheduling at a premium. Priority requires organization access.
- **`/sference-refresh`** — re-fetch the catalog on demand.
- **Cost accounting that matches the bill**: each message is priced at the per-tier rates `GET /v1/models` publishes for its model (off-peak rates inside the off-peak window), applied to the usage pi reports, including for interleaved streams. Nothing is derived: a tier the catalog publishes no prices for is neither offered nor priced.

## Upgrading to 0.13

Use `sference/glm-5.3` in scoped model lists and `glm-5.3` for `defaultModel` and `models.json` keys under `providers.sference.modelOverrides`. Replace old keys such as `zai-org/GLM-5.3` manually. Pi matches each variant separately, so a `glm-5.3` override does not apply to `glm-5.3-flex`.

## Running on Flex

Open `/model` and search for `flex`. For example, selecting `glm-5.3-flex` sends `model: "zai-org/GLM-5.3"` and `service_tier: "flex"` to sference. The suffix exists only in pi. Choose the ordinary model to return to realtime. You can also launch directly:

```bash
sference launch pi --model glm-5.3-flex
```

The [Flex wait budget](https://sference.com/docs/pricing) is **up to 30 minutes per request, best effort**, including each request after a tool result.

Leave `SFERENCE_MAX_QUEUE_WAIT_S` unset. On Flex the extension omits the usual 300-second queue limit so the API can start streaming keepalives while you wait. A limit set in the environment or the model's sampling parameters still applies and can reject a request before generation starts.

In the TUI, `flex · waiting 6m 05s` is elapsed time from stream creation until the first output, not an ETA. If requests overlap, the footer shows the oldest request still waiting. Use pi's normal interrupt to cancel. The extension doesn't resubmit the turn or switch tiers on a timer. The server can still time out, and pi's normal retry policy applies. If Flex isn't enabled for your organization, the API can serve the request at the default rate. The extension warns once if this happens on a Flex variant.

For HTTP 429 or 503, the extension respects `Retry-After` before Pi's next attempt on the same model selection. Time Pi already spent backing off counts toward the wait. You can interrupt it. Pi still controls which errors to retry and how many times (three agent retries by default). No extra retry loop or global timeout changes are needed.

## Requirements

- pi ≥ 1.8. The Flex and Priority variants require pi ≥ 1.9 for ranked model matching.
- Node.js ≥ 22.19 (pi 1.8's own floor)
- A sference account — sign up at [sference.com](https://sference.com)

## Development

The source lives in the [sference repository](https://github.com/s-ference/sference) under `cli/sference_cli/pi_extension`. Tests and typecheck need the devDependencies installed (`npm install`); the versions of the pi packages are pinned deliberately and bumped together with the extension's APIs.

```bash
npm install
npm test          # node --test with module mocks
npm run typecheck # tsc --noEmit
```

To try local changes in pi without publishing, install the directory directly:

```bash
pi install ./cli/sference_cli/pi_extension
```

## Versioning

`@sference/pi` is released in lockstep with the sference CLI: version `X.Y.Z` of the package ships the same extension code as CLI `X.Y.Z`. The CLI installs the package unpinned, so `pi update --extensions` can move the extension forward independently. The changelog below lists each release.

## License

Apache-2.0
