# Keller Web Advisory

Website audit reports and customer-requested implementation kits for opted-in business contacts and incoming audit requests.

## Local setup

1. Use Node.js 20 or newer and run `npm ci`.
2. Copy `.env.example` to `.env` and configure at least one AI provider, Brevo SMTP credentials and optional turboSMTP fallback credentials, `PUBLIC_BASE_URL`, `UNSUBSCRIBE_SECRET`, and `SENT_LEADS_HASH_SECRET`.
3. Keep `.env`, contact data, order state, and credentials private. Set `STATE_DIRECTORY` to persistent storage if the webhook host does not preserve its application directory across restarts.
4. Run `npm test` and `node --check` on the `.mjs` files before deployment.
5. Run the order server with `npm run webhook`. Expose it through HTTPS and configure the Paddle Billing webhook URL as `https://your-domain.example/webhook-delivery`, subscribed to `transaction.completed`.

The order server requires `PADDLE_WEBHOOK_SECRET`, `PADDLE_CLIENT_TOKEN`, and the three `PADDLE_PRICE_*` IDs. Configure `PADDLE_LINK_69`, `PADDLE_LINK_199`, and `PADDLE_LINK_449` with the matching Paddle checkout links. The storefront reads this public configuration from `GET /payment-links`; serve the storefront and webhook on the same origin or set `data-payment-config-url` in `index.html` to the webhook's public `/payment-links` URL. The page uses Paddle.js to pass customer email and order details as checkout customer data and transaction `customData`. If checkout configuration is unavailable, the modal prepares a checkout-support email request instead.

The webhook verifies Paddle's `Paddle-Signature` header and fulfills only completed transactions with a configured price ID and required customer-supplied data. The audit, report QA, suppression, unsubscribe, and Telegram notification flows remain in place. The $449 code kit contains suggestions for review; it does not deploy changes.

## Authorized passive security audits

`security-audit.mjs` checks only public HTTPS response headers and public DNS TXT/SPF records. It refuses to run without an explicit `allows_automated_scanning: true` authorization object and evidence. Paid checkout asks the customer to confirm control of or authorization for the submitted website; opt-in batch rows require the separate `security_audit_authorized`, `security_audit_authorized_at`, and `security_audit_authorization_evidence` columns. Email consent alone does not authorize a security audit. Reports include the passive results or state that no security scan was performed. No `/.env` or other secret-file probes are made.

`authorized-targets.json` enables only the owner-authorized `kelleraudit.software` self-audit. The listed third-party VDP domains remain disabled until exact-host authorization evidence explicitly permits automated scanning. Add only exact hostnames with verifiable permission evidence. Optional `feeds` must each be explicitly marked `allows_automated_scanning: true`; fetched feeds must also mark scanning allowed at the top level and each target record must carry its own explicit authorization and evidence. Feeds are HTTPS-only, redirect-disabled, and size-limited.

The configured HackerOne data feed is fetched as a scope-candidate source: only open programs with `offers_bounties: true` and exact, submission-eligible URL assets are considered; wildcard, path-specific, out-of-scope, and non-URL assets are excluded. This dataset does not authorize automated scanning. A HackerOne candidate is scanned only when the exact hostname is also in `targets` with `allows_automated_scanning: true`, valid authorization evidence, and `scope_source: "hackerone"`. The recon workflow processes at most 35 unique assets sequentially per run and does not write target or contact data back to the repository.

The six-hour `.github/workflows/ocean-swarm.yml` job requires `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and any configured AI router keys. Groq, Gemini, Mistral, and Cohere accept plural key variables (`GROQ_API_KEYS`, `GEMINI_API_KEYS`, `MISTRAL_API_KEYS`, `COHERE_API_KEYS`) alongside their singular forms; comma- or newline-separated values are trimmed and the first non-empty, non-placeholder key is used. OpenRouter uses `OPENROUTER_API_KEY`. AI summaries contain only bounded findings from explicitly authorized passive audits; the system falls back to the evidence-only summary if all configured models fail. Free-tier model availability and quotas are provider-controlled and may change.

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
