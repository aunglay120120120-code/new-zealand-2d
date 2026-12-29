# New Zealand 2D v1
Independent Worker source, based on supplied project. Kraken ETH/USD integration and existing round logic retained. SET/VALUE labels are crypto-derived, not Thai SET.

## Setup
1. npm install
2. npx wrangler kv namespace create DATA
3. Replace REPLACE_WITH_NEW_KV_NAMESPACE_ID in wrangler.jsonc with the new ID. Do not reuse old KV.
4. Configure your own Turnstile site key in wrangler.jsonc and set TURNSTILE_SECRET_KEY and ADMIN_PASSWORD as Worker secrets (check admin code for required secret names).
5. npx wrangler deploy; open / and /admin.

No deployment, APK or live browser/API verification performed. Existing admin and result logic retained; verify before use. Storage is KV + Durable Objects, not D1. UI is an approximation of reference, with cropped decorative assets.
