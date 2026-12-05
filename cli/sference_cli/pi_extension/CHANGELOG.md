# Changelog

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
