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
- **System One decision models** (`sference/Cloudflare/clef` and friends) registered as classifiers, so pi's `codemode` `models.classify()` answers structured decisions with them.
- **`/sference-tier [flex|priority|off]`** — request scheduling tiers: `flex` for discounted tokens at lower priority, `priority` to be scheduled ahead of default traffic at a premium. Omit the argument to cycle.
- **`/sference-refresh`** — re-fetch the catalog on demand.
- **Cost accounting that matches the bill**: flex discounts, priority premiums and off-peak windows are applied to the usage pi reports, including for interleaved streams.

## Requirements

- pi ≥ 1.8 (this extension compiles against the 1.8 APIs; `import.meta.url` is used to avoid double-registration when a leftover local copy exists)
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
