# Night Owl 2D — Tartay feature parity build

This build keeps the Night Owl 2D identity, visual assets, Cloudflare Worker name, existing D1 database binding and database ID from the supplied Night Owl project. It ports/retains the Tartay 2D workflow features supported by the supplied Tartay source.

## Included
- Eight scheduled rounds (05:00 PM through 12:00 AM, Asia/Yangon operational time).
- Tartay public Live Market API integration at `https://tartay2d.com/api/market`.
- Public state, today's results, date/history APIs and daily/weekly gift APIs.
- Admin login, SET/VALUE-to-2D calculation, Save Schedule, Publish Now, Auto Publish, Undo Publish and save-all-rounds.
- Scheduled auto-publish via the existing every-minute Worker cron.
- Admin round status: `✓ Updated` is shown only when the backend reports that the round is public; scheduled/pending states remain distinct.
- System status, admin audit log, JSON backup, safety-backup-before-restore and merge restore.
- Calendar history browsing across up to 365 days.
- Existing Night Owl design/assets and existing D1 configuration retained.

## Important
- No D1 database was created, deleted, renamed or migrated by this source edit. The existing `DB` binding and database ID are preserved.
- Deployment has not been performed from this environment. Cloudflare secrets (including `ADMIN_PASSWORD`) and production API availability must be verified in the target account.
- The upstream Live Market API is read-only for live market data; Admin result publishing remains controlled by the Night Owl Worker and its existing D1 database.
\n\n## Public display correction (2026-12-29)\n- All eight round result tiles show `--` until the official `/api/state` response contains a published result for that round.\n- Removed client-side synthetic SET/VALUE stepping and calculated 2D previews; live market data is no longer used to invent or preview a result.\n- The large top display is an independent Live 2D, continuously calculated from the current upstream SET/VALUE and never freezes when a round is published.
- Each unpublished round shows `--` for Result and the current upstream SET/VALUE.
- Each published round keeps its official Result plus the SET/VALUE snapshot saved at publication; later live market changes do not alter that round.
- Manual Publish Now snapshots missing SET/VALUE from the live API and refuses to publish if neither live nor admin-entered values are available.
- Scheduled auto-publish waits until both SET and VALUE snapshots exist, avoiding an official result record with missing market values.\n

## Round display correction (v23)
- All eight rounds show `--` until a valid two-digit result is public from `/api/state`.
- Live SET/VALUE is not used to calculate or animate a 2D result.
- Removed the blinking result animation to reduce visual flicker.
- Public API filters out rows without a valid two-digit result.
- Service worker cache version bumped to v23.

## Validation performed (2026-12-29)
- JavaScript syntax checks passed for the Worker, public app, admin, history, gift, and test scripts.
- `node test.cjs` passed, including a simulated public-renderer test covering all eight rounds, frozen published SET/VALUE, live pending SET/VALUE, and independently calculated Live 2D.
- Existing D1 binding/database ID and all original design assets were retained.
- Live upstream API availability could not be externally verified from this environment (DNS/network access unavailable); the Worker remains configured to call `https://tartay2d.com/api/market`.
- Cloudflare deployment and production D1 behavior were not run from this environment.
