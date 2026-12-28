# Changelog

## 0.14.0

- Initial release of `@sference/opencode`: a native OpenCode v2 plugin for
  sference with live `/v1/models` catalog discovery (chat on `/v1/responses`
  and System One decision models on `/v1/systemone`), persistent catalog cache,
  RFC 8628 SSO device login + API key + `SFERENCE_API_KEY` env auth, short
  lowercase chat IDs, thinking-effort variants (omitting `none` for
  always-reasoning models), `-flex` and `-priority` speed variants with
  off-peak pricing, queue-wait and `max_output_tokens` request tuning,
  `Retry-After` respect on 429/503 retries, and `/sference-refresh`.
