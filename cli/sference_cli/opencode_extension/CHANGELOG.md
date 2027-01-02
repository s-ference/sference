# Changelog

## 0.15.0

- Price each variant at the per-tier rates `GET /v1/models` publishes
  (`pricing.tiers.<tier>.rates`, or `off_peak_rates` inside the model's
  off-peak window), instead of deriving flex and priority prices from list
  price with fixed multipliers. The `SFERENCE_FLEX_PRICE_FACTOR` and
  `SFERENCE_PRIORITY_PRICE_FACTOR` environment variables are gone.
- Offer a `-flex` or `-priority` variant only for a model the catalog
  publishes prices for on that tier.
- Refresh the seed catalog to the live `/v1/models` of 2027-01-02: the
  retired GLM 5.3 is replaced by GLM 5.4, and the decision models are
  included, so the picker before the first fetch matches the live one.

## 0.14.0

- Initial release of `@sference/opencode`: a native OpenCode v2 plugin for
  sference with live `/v1/models` catalog discovery (chat on `/v1/responses`
  and System One decision models on `/v1/systemone`), persistent catalog cache,
  RFC 8628 SSO device login + API key + `SFERENCE_API_KEY` env auth, short
  lowercase chat IDs, thinking-effort variants (omitting `none` for
  always-reasoning models), `-flex` and `-priority` speed variants with
  off-peak pricing, queue-wait and `max_output_tokens` request tuning,
  `Retry-After` respect on 429/503 retries, and `/sference-refresh`.
