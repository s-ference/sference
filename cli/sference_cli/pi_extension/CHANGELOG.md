# Changelog

## 0.13.0

- Use short, lowercase chat IDs in Pi. For example, use `glm-5.3` instead
  of `zai-org/GLM-5.3`. Rename saved selections and `modelOverrides` keys
  to match. Decision IDs and API requests keep the catalog IDs.
  The Pi launcher ignores `SFERENCE_MODEL` and defaults to
  `deepseek-v4.1-flash-1214` unless you pass `--model`.

- Select the tier by model in `/model` or with `--model` (pi 1.9+). Choose
  the ordinary chat model for realtime or its `-flex` or `-priority` variant.
  This replaces `/sference-tier` and the launch-time tier override.
- Let Flex streams open while queued instead of imposing a five-minute queue
  limit on every turn. Explicit limits still apply. The footer shows how long
  the stream has been waiting for its first output.
- Respect `Retry-After` on 429 and 503 responses across Pi's chat retries.
  Waiting is interruptible and does not increase the number of attempts.

## 0.9.0 - 2026-12-05

- Initial npm release. The sference pi extension: a `sference` provider with the
  live `/v1/models` catalog (chat and System One decision models), SSO login via
  `/login sference`, `max_queue_wait_s` request tuning, `/sference-tier` (flex,
  priority) and `/sference-refresh`, and cost accounting recomputed with flex,
  priority and off-peak rates.
- A load guard keeps a leftover pre-npm local copy (the directory
  `~/.pi/agent/extensions/sference/`) from double-registering the provider and
  commands; the npm package takes precedence.
- Versions track the sference CLI release that ships the same code. The CLI
  installs this package without a version pin, so `pi update --extensions`
  can update the extension independently of the CLI.
