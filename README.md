# Keller Web Advisory

Website audit reports and customer-requested implementation kits for opted-in business contacts and incoming audit requests.

## Local setup

1. Use Node.js 20 or newer and run `npm ci`.
2. Copy `.env.example` to `.env` and configure at least one AI provider, Brevo SMTP credentials and optional turboSMTP fallback credentials, `PUBLIC_BASE_URL`, `UNSUBSCRIBE_SECRET`, and `SENT_LEADS_HASH_SECRET`.
3. Keep `.env`, contact data, order state, and credentials private. Set `STATE_DIRECTORY` to persistent storage if the webhook host does not preserve its application directory across restarts.
4. Run `npm test` and `node --check` on the `.mjs` files before deployment.
5. Run the order server with `npm run webhook`. Expose it through HTTPS and configure the Lemon Squeezy webhook URL as `https://your-domain.example/webhook-delivery`, subscribed to `order_created`.

The order server requires `LEMON_SQUEEZY_WEBHOOK_SECRET` and the three `PAYMENT_VARIANT_*` IDs. Set `PAYMENT_LINK_69`, `PAYMENT_LINK_199`, and `PAYMENT_LINK_449` to HTTPS checkout URLs. The storefront reads them from `GET /payment-links`; serve the storefront and webhook on the same origin or set `data-payment-config-url` in `index.html` to the webhook's public `/payment-links` URL. When a payment link is empty, the service button falls back to a polite email request.

Checkout passes `company_name` and `website` as custom data. Full Blueprint checkout also passes `competitor_1`, `competitor_2`, and `competitor_3`. The webhook only fulfills paid orders with a valid signature and the required customer-supplied data. The $449 code kit contains suggestions for review; it does not deploy changes.

## Opt-in email rules

`run-batch.mjs` audits and emails only rows with affirmative `email_consent`, a recognized `consent_source` (`explicit_opt_in`, `incoming_request`, `opt_in_form`, or `website_form`), a valid past `consent_at`, and non-empty `consent_evidence`. The directory lookup's `osm` source is not accepted as consent and is never scheduled by the workflow.

The CSV columns are:

```csv
company_name,website,email,competitors,email_consent,consent_source,consent_at,consent_evidence
```

`competitors` may be a JSON array or three URLs separated by `;` or `|`. Full Blueprint jobs require exactly three distinct HTTPS sites. The batch defaults to 25 messages per UTC day and waits a randomized 45–90 seconds between sends. Email QA requires verified findings, a message under 110 words, the mailing address, and signed RFC 8058 one-click unsubscribe headers; suppressed or unconsented contacts are not sent.

## Scheduled workflow

`.github/workflows/daily-outreach.yml` runs daily at 15:00 UTC. Configure these GitHub Actions secrets/variables:

- Secret `OPT_IN_LEADS_CSV_B64`: base64-encoded CSV with the header above; the CSV is written to the ephemeral runner and is never committed.
- Secrets `SENT_LEADS_HASH_SECRET`, `UNSUBSCRIBE_SECRET`, Brevo `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS`, and optionally turboSMTP `TURBO_SMTP_HOST`, `TURBO_SMTP_PORT`, `TURBO_SMTP_USER`, and `TURBO_SMTP_PASS`, plus `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
- Variables `PUBLIC_BASE_URL`, optional `DAILY_LIMIT`, `SMTP_FROM`, and `TURBO_SMTP_FROM`.
- Brevo is attempted first; turboSMTP is used if Brevo delivery fails. SMTP host values may include a leading `https://`, which is removed before connecting.
- If the webhook server is hosted separately, also configure secret `STATE_SYNC_TOKEN` and variable `SUPPRESSION_SYNC_URL` with the server's HTTPS `/suppression-list` endpoint. The workflow fetches this authenticated, hashed list before sending.

The workflow commits only `sent-leads.json` and `suppression-list.json`, which contain HMAC hashes rather than customer email addresses. It intentionally does not commit `leads.csv` or any raw contact data. Keep the webhook host's order and suppression state on persistent storage; configure suppression sync when the scheduled runner is on a separate host.

## Packages

- $0 Free Diagnostic Summary
- $69 Website Speed & Conversion Diagnostic
- $199 Full Conversion & Competitor Blueprint
- $449 8-Agent Auto-Fix Ready-to-Deploy Kit

The storefront contains the service terms, privacy policy, contact details, and 7-day refund policy.
