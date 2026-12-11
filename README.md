# peanut-count

A double-entry ledger for a small server and its clients. The Rust executable
bundles SQLite and serves MCP directly. Each device has its own SQLite file and
can record entries offline. The Cloudflare edge service holds the shared history. Beancount text is generated on demand.

## Repository layout

| Directory | Component |
| --- | --- |
| [services/server](services/server) | Rust CLI, sync, and MCP server |
| [services/edge](services/edge) | Cloudflare sync, passkeys, magic links and ledger backups |
| [crates/peanut-core](crates/peanut-core) | Ledger validation, booking, the op log ([OPS.md](crates/peanut-core/OPS.md)), and Beancount export |
| [crates/peanut-core-wasm](crates/peanut-core-wasm) | WASM build and TypeScript loader for the ledger core |
| [apps/ios](apps/ios) | React Native iOS client: manual entry, PDF statement import, email review and budgets |
| [training/statement-parser](training/statement-parser) | Training and evaluation for statement-row classification |

## Monorepo / Turborepo

Install Node.js 26 LTS, npm 11.21.3, rustup, and uv 0.13.13 or newer
with access to Python 3.9 or newer. Rustup reads `rust-toolchain.toml`
to select Rust 1.89.0 with Clippy, rustfmt, and the `wasm32-unknown-unknown`
target. From the repo root:

```sh
npm ci
npm run build
npm run test
npm run lint
npm run check
```

Turborepo discovers the Cargo and uv workspaces through experimental
integrations. The default build produces the Rust debug binary, an
optimized WASM module and the bundled edge Worker. Run
`npx turbo run build --filter=peanut-count -- --release` to build the binary
with the same release profile as CI (the Worker's `wrangler` build takes no
`--release` flag).
Locally, Turbo can narrow Rust tests to affected crates. CI runs
`cargo test --workspace --locked` on every build and uses Turbo to run other
workspace tests, including Node tests for the mobile app and WASM adapter.
The statement parser has no runtime dependencies and uses locked ty for
`npm run check`.
Run `uv lock` after changing Python workspace metadata or dependencies.
Turbo caches the final Rust binary and task logs. Keep native iOS builds
in the [iOS setup guide](apps/ios/README.md).

## Edge service

The Cloudflare Worker authenticates devices, assigns a per-user sync sequence in a SQLite Durable Object and backs up the op-log and Beancount export to R2. From the repository root, install the workspaces, build the ledger core's WASM module and start the local Worker.

```sh
npm ci
npm run build -w @peanut/core-wasm
cd services/edge
umask 077
echo "JWT_SECRET=$(openssl rand -hex 32)" > .dev.vars
npx wrangler d1 migrations apply REGISTRY --local
npm run dev
```

Preserve an existing `.dev.vars` when restarting. The compatibility date for deployment is in `wrangler.jsonc`. The tests run on `@cloudflare/vitest-plugin` with the same compatibility date. From the repository root run `npx turbo run build lint test --filter=peanut-count-edge` to bundle the Worker and exercise the HTTP, D1, SQLite and R2 paths.

**Ledger core.** The Durable Object validates and books every op with `@peanut/core-wasm`. Turbo builds the WASM module before the Worker's build, lint and test tasks. Rebuild it after changing `crates/peanut-core` when running `wrangler dev`. Signing in provisions the ledger, which opens `Assets:Cash` and `Expenses:Uncategorized` as ordinary sync ops authored by `system`. Op bodies follow [OPS.md](crates/peanut-core/OPS.md) (ledger format 2): push `{"op": ...}` bodies, or v1 bare entries, which are read as creates. The DO stores and returns the canonical format 2 body, applies status changes to `directives` and keeps `merchant_aliases` in step with the aliases that merges learn. A push is rejected with `invariant` when the ledger could no longer be exported. Every pushed or emailed create goes through the matcher ([OPS.md](crates/peanut-core/OPS.md) "Matcher"): an unambiguous manual entry and email alert are merged by a `system` op committed right after the create, which the push acknowledgment reports as `auto_merge: {op_id, seq, body}`. An ambiguous match is committed as a draft with `possible_duplicate_of`; a confirmed entry pushed that way comes back as that draft, which the CLI treats as an annotation of its push. An automatic merge never confirms an entry: a draft it keeps stays a draft for review. Locally, `wrangler dev` writes magic-link emails to `services/edge/.wrangler/tmp/email/` instead of sending them.

| HTTP endpoint | Request and result |
| --- | --- |
| `POST /v1/auth/magic/request` | Send `{email, code_challenge}`, where `code_challenge` is the unpadded base64url SHA-256 of a random `verifier` (43–128 URL-safe characters) the client keeps. The email contains a 15-minute link with the token in its URL fragment. |
| `POST /v1/auth/magic/verify` | Send `{token, verifier, device_id}` to sign in or create the account. Only the client holding the verifier can use the link, so a forwarded link signs nobody in. The response also carries the account `email`. To add a verified address to an existing account, use its bearer token for both request and verification. |
| `POST /v1/auth/passkey/{register,login}/options` | Send `{device_id}`. Pass `options` to the authenticator and keep `challenge_id`. Authenticated registration enrolls another passkey for that user. |
| `POST /v1/auth/passkey/{register,login}/verify` | Send `{challenge_id, response}`. For enrollment, include the account's bearer token. |
| `POST /v1/auth/refresh` | Send `{refresh_token}`. Successful sign-in and refresh return `user_id`, `device_id`, `access_token`, `expires_in` and a new `refresh_token`. Store the replacement before the next refresh. While an account deletion is pending, refresh still works but the token only authorizes `DELETE /v1/me`. |
| `GET /v1/sync?since=0&limit=500` | Read `ops` ordered by `seq`, plus `head`, `more` and `min_client_version`. |
| `POST /v1/sync` | Send `{device_id, base_seq, ops: [{op_id, body}]}`: at most 500 ops and 2 MiB, otherwise 413 `too_large`. The response includes `min_client_version`. Inspect each accepted or rejected result and pull the gap. Besides the PLAN §5 codes, a rejection can carry `internal` when the ledger core failed on that op; the other ops in the push are still processed. |
| Both sync endpoints | Send `X-Peanut-Client: ios/<version>` or `cli/<version>` on every edge request. Authenticated sync below the SemVer minimum returns HTTP 426 with `{code: "client_too_old", min_client_version}`. Missing or malformed versions are treated as unknown. Unauthenticated sync returns 401 and includes `min_client_version`. |
| `GET /v1/export.beancount` | Download the current ledger as UTF-8 text with a UTC-dated attachment filename. Send the returned `ETag` in `If-None-Match` to receive 304 when the rendered bytes are unchanged. A ledger that cannot be exported returns 422 with the core's error code. |
| `GET /v1/me`, `POST /v1/me/inbound/rotate` | Read or rotate the account's inbound address. |
| `GET /v1/inbox?limit=50` | List open notices and Gmail forwarding confirmations as `{emails, gmail_confirmations, next_cursor}`. Pass `next_cursor` as `cursor` for the next page. The limit can be at most 200. |
| `POST /v1/inbox/<fp>/resolve` | Send `{op_id}` with optional corrected `date`, `amount`, `currency`, `merchant`, `account` and `category`. Push the manual entry first. An unknown op returns 409 `stale_target`. |
| `POST /v1/inbox/<fp>/dismiss` | Clear the notice or Gmail confirmation from the inbox. |
| `POST /v1/inbox/<fp>/reparse` | Reparse retained MIME with current settings and return `{status}`. A missing or expired copy returns 404. Sender trust is not re-checked: DKIM and the sender allowlist were checked when the email arrived. Mail that arrived without the signature coverage or recipient needed to book stays in review. |
| `GET /v1/settings`, `PATCH /v1/settings` | Read `{auto_merge, allowed_senders, account_hints, category_rules}`. Send `{auto_merge}` to turn automatic merges on or off. It defaults to true. When off, a match the matcher would merge is committed as a draft with `possible_duplicate_of` instead. |
| `PUT /v1/settings/allowed_senders` | Replace `{allowed_senders}` and return the stored list. Use exact bank sender domains. Public mailbox provider domains are rejected. |
| `PUT /v1/settings/account_hints` | Replace `{account_hints}` and return the stored list. Each row has `{bank, card_last4, account}`. An empty `card_last4` gives a bank-wide fallback. |
| `PUT /v1/settings/category_rules` | Replace `{category_rules}` and return the stored list. Each row has `{id, priority, match, account}`. Higher priorities win, with rule ID breaking ties. `match` is a case-insensitive merchant substring. |
| `GET /v1/activity?limit=50` | List automatic merges and categorizations, newest first, as `{items: [{id, kind, summary, created_at, undo?}], next_cursor, unmerge_stats}`. `kind` is `auto_merge` or `auto_categorize`. `undo` is the op body to push to undo the action: an `unmerge`, or an `amend` that puts an email draft back on `Expenses:Uncategorized`. It is left out once undoing would no longer restore the entry exactly, and the ledger refuses a stale `amend` undo with `stale_target`, so each undo works once and never erases a later edit. Clients must push `undo` exactly as served (key order aside); a rebuilt body is an ordinary op without that protection. `unmerge_stats` counts automatic merges and (automatic) unmerges per email template and bank merchant. Pass `next_cursor` as `cursor` for the next page. The limit can be at most 200. |
| `DELETE /v1/me` | Delete the account's R2 snapshots and archived emails, DO storage and registry rows. If a step fails, the request can be retried, and a cron trigger (every 30 minutes) finishes any pending deletion. |

The auth endpoints return 400 with `{error: {code: "schema", message: "Expected a JSON object"}}`
for malformed JSON.

Use `Authorization: Bearer <access_token>` for sync, export and account endpoints. Access tokens last 15 minutes. Replaying a rotated refresh token revokes that login's session family. The exception is a retry within 60 seconds whose replacement token was never used, as when a response is lost: it receives a fresh replacement, and the unused one is revoked. Request bodies other than sync pushes are capped at 64 KiB.

The ledger schedules a backup ten minutes after the first write since its last backup. The same 30-minute cron that retries deletions walks active D1 users in pages of 100, with up to five ledger calls at a time. Each invocation processes up to four pages and starts no new page after 15 seconds. It saves the cursor after each page, runs lazy migrations as objects start, and schedules an alarm for initialized ledgers that still need an export for the UTC day. The maximum scan rate is 19,200 users per day, and slow runs may cover fewer. Larger registries can take more than a day to scan. Failed ledger calls are logged and retried when the scan reaches them again. Deletions are retried least recently attempted first, with untried accounts first. Worker error logs report how many accounts have been pending for more than one day.

| Files under `users/<user_id>/` | Latest | Daily |
| --- | --- | --- |
| Gzipped op-log | `latest.ndjson.gz` | `daily/<UTC date>.ndjson.gz` |
| Beancount | `exports/latest.beancount` | `exports/daily/<UTC date>.beancount` |

The alarm retains daily files from the **last 30 calendar days**, including today in UTC, and preserves the newest dated Beancount export beyond that window. Both formats store the ledger sequence in R2's `head` custom metadata. If Beancount rendering fails, the latest and current-day Beancount files are cleared before the new op-log is written. When rendering succeeds, the alarm overwrites the existing files and clears a stale Beancount file if its op-log advances and publication fails. Existing Beancount files from before the `exports/` layout age out with the original daily snapshots.

## Deployment

### One-time setup

1. Set up Cloudflare Workers Paid. Run `npm ci` and
   `npx turbo run build --filter=peanut-count-edge` from the repository root.
   Run the Wrangler commands below from `services/edge` with your Cloudflare
   credentials. Use a separate shell for each environment. In each shell,
   set `CLOUDFLARE_ACCOUNT_ID` to that environment's account ID and run its
   commands there.

   Create the staging resources.

   ```sh
   npx wrangler d1 create peanut-registry-staging
   npx wrangler r2 bucket create peanut-backups-staging
   ```

   Create the production resources.

   ```sh
   npx wrangler d1 create peanut-registry-production
   npx wrangler r2 bucket create peanut-backups-production
   ```

   Paste each D1 UUID into its environment's `database_id` in
   [wrangler.jsonc](services/edge/wrangler.jsonc). D1 uses the UUID and R2 uses
   the bucket name. Leave the top-level bindings for local development.

2. Put each environment's hostnames in a Cloudflare zone in its account.
   In each deployed environment, fill in `APP_DOMAIN` (HTTPS host and passkey relying party),
   `INGEST_DOMAIN` (inbound mail host), `MAIL_FROM` (magic-link sender), and
   `APPLE_APP_ID` (Apple Developer Team ID, a dot, and that app's bundle ID).
   `rg -n 'REPLACE_ME|example[.]com|00000000-0000-4000-8000-000000000000' services/edge/wrangler.jsonc apps/ios/{app.config.js,eas.json}`
   from the repository root finds the placeholders, including the local
   defaults. Staging sync smoke tests can use the Worker's `workers.dev` URL
   before DNS and mail setup.

3. Apply the initial D1 migrations and deploy both Workers from the same
   tested commit. Run these commands in the staging shell.

   ```sh
   npx wrangler d1 migrations apply peanut-registry-staging --remote --env staging
   npx wrangler deploy --env staging
   ```

   Run these commands in the production shell.

   ```sh
   npx wrangler d1 migrations apply peanut-registry-production --remote --env production
   npx wrangler deploy --env production
   ```

   Set the secrets before sharing either URL. Generate a separate random
   signing secret and encryption key for each environment. `JWT_SECRET` signs
   access tokens. `RAW_EMAIL_KEY` is 32 random bytes in unpadded base64url and
   enables 14-day storage of encrypted raw email. Generate the staging smoke
   secret once and retain the same value for GitHub. Store secrets in a
   password manager and keep them out of shell history and source control.

   In each shell, set `environment` to its matching name (`staging` or
   `production`) before running these two commands.

   ```sh
   openssl rand -hex 32 | npx wrangler secret put JWT_SECRET --env "$environment"
   openssl rand -base64 32 | tr '/+' '_-' | tr -d '=\n' | npx wrangler secret put RAW_EMAIL_KEY --env "$environment"
   ```

   Set these two secrets from the staging shell.

   ```sh
   openssl rand -hex 32
   npx wrangler secret put SMOKE_TEST_SECRET --env staging
   npx wrangler secret put STAGING_MAIL_RECIPIENTS --env staging
   ```

   Paste the last generated value into the smoke secret prompt and enter a
   comma-separated list of team mailboxes for `STAGING_MAIL_RECIPIENTS`. During
   encryption key rotation, retain previous keys in `RAW_EMAIL_PREVIOUS_KEYS`
   as a JSON array until all corresponding raw objects expire. Rotating
   `JWT_SECRET` invalidates existing access tokens until their next refresh.

4. In **Workers & Pages › Worker › Settings › Domains & Routes**, attach
   each `APP_DOMAIN` as that Worker's Custom Domain. Once it is live,
   use that HTTPS origin for smoke tests. If managing routes in the dashboard,
   leave `routes` unset in Wrangler and set `workers_dev` to `false` after moving
   off the default host. To manage routes in Wrangler
   instead, add a `routes` entry under each deployed environment with
   `pattern` set to its real `APP_DOMAIN` and `custom_domain` set to `true`.
   Give the deploy token Workers Routes Write on the corresponding zone
   when deploying route changes. [Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

5. In **Email Service › Email Routing**, onboard each `INGEST_DOMAIN`,
   publish the required DNS records and enable a catch-all with **Send to a
   Worker** pointing to that environment's Worker. In **Email Sending**,
   onboard each `MAIL_FROM` domain and verify SPF, DKIM and DMARC. Request a
   staging magic link on an allowlisted team mailbox, then forward a
   synthetic fixture email from a verified sender to that staging account's
   inbound address. Check the staging inbox or ledger before deleting the
   test account. [Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/) ·
   [Email authentication](https://developers.cloudflare.com/email-service/concepts/email-authentication/)

6. In GitHub **Settings › Environments**, create `staging` and `production`.
   Under **Deployment branches and tags**, choose **Selected branches and
   tags** for both. Add the branch rule `main` to staging. Add the branch
   rule `main` and the tag rule `edge-v*` to production. Add a required
   reviewer to production. These GitHub environment rules enforce which
   workflow refs can use deployment secrets. The production job's ancestry
   check validates the commit it checks out and can be changed by editing
   the workflow file. Protect `main` and restrict creation and moves of
   `edge-v*` tags to release operators.

   Use separate Cloudflare accounts for staging and production. Set
   `CLOUDFLARE_ACCOUNT_ID` and a separate `CLOUDFLARE_API_TOKEN` in each
   GitHub environment. Give each token Workers Scripts and D1 edit access
   in its account. On a shared account, the staging token can modify
   production Workers and D1, so guard it like the production token.
   Scope any R2 permissions to the environment's bucket. Use **R2 Buckets**
   resource scope for bucket item access on Cloudflare API tokens. Scope
   any R2 object access tokens used for backup and restore to the same
   environment's bucket.

   Add `SMOKE_TEST_SECRET` as a secret in staging only, with the same value
   as on the Worker. Set the environment variable `EDGE_BASE_URL` in each to
   its deployed HTTPS origin. When setup is ready, set the repository Actions
   variable `EDGE_DEPLOY_ENABLED` to `true`.
   [GitHub environment protection rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) ·
   [Cloudflare token resource scopes](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/) ·
   [R2 token scopes](https://developers.cloudflare.com/r2/api/tokens/)

7. Open production **Workers & Pages › Metrics** and check script errors,
   HTTP 5xx responses and email invocation failures. In **Observability**,
   save queries filtered to the production Worker for `Edge request failed`
   and `Email handler failed`. Set email monitors for the request error
   threshold and for handler failures, and enable Workers Issues failure
   notifications for the operator. Verify alert delivery with an equivalent
   staging monitor and a controlled failure. Review parse failures from the
   staging fixtures by template and track automatic unmerges by template
   with `/v1/activity` `unmerge_stats`. [Workers Metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) ·
   [Workers Logs and Monitors](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)

### Releases and rollback

A successful **Build and test** run for a push to `main` starts staging.
Staging checks that the tested commit is still the tip of `main` before
applying migrations. If `main` has moved on, the run succeeds with a skip
message and leaves staging untouched. Otherwise it applies D1 migrations,
publishes the Worker and checks sign-in, push, pull, retry and export with a
synthetic account that it then deletes.

After the commit passes staging, push an `edge-v*` tag or use **Run workflow**
on **Deploy edge** from `main` with the tested ref. An empty input selects
the highest version-sorted stable tag of the form `edge-vMAJOR.MINOR.PATCH`.
Before production builds or migrates, it checks that the selected commit
is on `main`, has a successful **Build and test** push run on `main`, and
has a successful staging smoke step in **Deploy edge** for the same commit.
A staging run skipped after `main` moves cannot qualify a release.
Production requires reviewer approval and runs the public smoke checks.

To restore the previous Worker version, run
`npx wrangler rollback --env production` from `services/edge`, then run the
production smoke checks from `services/edge` with
`node scripts/smoke.ts --env production --base-url "$EDGE_BASE_URL"`.
A Worker rollback changes code and versioned
configuration only. D1 migrations have already written to the database, and
Durable Object storage also stays at its current state.

Use expand/contract migrations. Add tables, nullable columns, defaults or
indexes first. Keep the old Worker able to read and write the expanded schema.
Backfill separately where needed and switch readers and writers over. Drop
old fields only in a later release after the rollback target and all writers
have stopped using them. Apply the same approach to SQLite Durable Object
schema migrations. Keep accepting every op format that a supported client can
send. Changes to WASM validation, booking or matching that change the meaning
of existing ops require a new format.

To raise `MIN_CLIENT_VERSION`, ship the compatible CLI and iOS builds first.
Set the new SemVer minimum in staging and verify that below-minimum builds
see HTTP 426 while supported builds can pull and push. Verify that an iOS
build blocked by 426 can still add entries to its outbox. Publish the
production minimum only once the update is available to users. The threshold
applies to both platforms. Older builds that omit the version header retain
access, so allow time for them to migrate before removing an op format. If
the minimum was set too high, deploy the previous value and tell affected iOS
users to relaunch the app to resume sync.

### Staging restore drill

1. Use a disposable staging account with synthetic data. Save the user ID
   and time in UTC, and record the sync head and Beancount export. Wait for
   its R2 backup to appear. Add a second identifiable entry, then pause
   client writes, routing to the staging email handler and automatic staging
   deploys for the drill. Treat D1 Time Travel as a rewrite of the entire
   staging registry and coordinate a maintenance window with other testers.

2. Use a temporary staging Worker revision for the DO recovery. Give
   `UserLedger` a one-off RPC that checks `ENVIRONMENT === 'staging'` and
   checks its name against the disposable user ID. Invoke it from a temporary
   staging scheduled handler. Use `ctx.storage.getBookmarkForTime(new Date(timestamp))`
   with the time recorded before the second entry. Schedule
   `ctx.storage.onNextSessionRestoreBookmark(bookmark)`, retain its returned
   undo bookmark privately, and call `ctx.abort()` to restart the object.
   Remove the scheduled recovery call before checking the recovered ledger
   so a later tick cannot repeat the restore. Sign in again on a fresh
   device and check the earlier head and export. PITR covers 30 days of DO
   SQLite and key-value storage. A device previously synced past the restored
   head needs reconciliation before it syncs again. [Cloudflare DO recovery API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#point-in-time-recovery-pitr)

3. Record an RFC 3339 time before a disposable registry change, such as
   rotating the account's inbound alias. From `services/edge`, set
   `restore_at` to that time. First record the current bookmark for undo,
   then verify the intended point and restore it.

   ```sh
   npx wrangler d1 time-travel info peanut-registry-staging --env staging
   npx wrangler d1 time-travel info peanut-registry-staging --timestamp "$restore_at" --env staging
   npx wrangler d1 time-travel restore peanut-registry-staging --timestamp "$restore_at" --env staging
   ```

   Check that the original alias is back for the staging account and verify
   sign-in, sync and routing. To undo the drill, repeat the restore with
   `--bookmark "$undo_bookmark"` in place of `--timestamp "$restore_at"`.
   If restoring before a schema change, pair the restored database with
   compatible Worker code before opening traffic. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

4. Retrieve the R2 snapshots with the same recorded head. Use private local
   storage and set `drill_user` to the staging user ID and `drill_day` to the
   snapshot's UTC date. Check the R2 objects' `head` metadata in the dashboard.

   ```sh
   umask 077
   npx wrangler r2 object get "peanut-backups-staging/users/$drill_user/daily/$drill_day.ndjson.gz" --remote --env staging --file restore.ndjson.gz
   npx wrangler r2 object get "peanut-backups-staging/users/$drill_user/exports/daily/$drill_day.beancount" --remote --env staging --file restore.beancount
   gzip -t restore.ndjson.gz
   bean-check restore.beancount
   ```

   Decompress the snapshot and compare op IDs and sequences through its head
   with the restored DO. Compare the Beancount file with the export at that
   head. The Beancount file can be opened directly for offline recovery.
   The op-log snapshot is a replay input for offline ledger reconstruction.
   It carries ledger ops only. Credentials, inbound aliases and inbox state
   require D1, DO or separate recovery. The Worker has no R2 restore endpoint.

5. Redeploy the normal staging revision, remove temporary recovery code and
   local copies, delete the drill account, then resume routing and staging
   deploys. Record the chosen bookmark, recovered head and verification
   results privately. Run the staging smoke test again.

### Launch

Complete the [iOS distribution steps](apps/ios/README.md#distribution). Verify
internal TestFlight sign-in and sync against staging and complete the restore
drill. Check production secrets, reviewer approval, alerts and client minimum.
Publish the privacy policy and account deletion instructions for App Store
review. Ship any issuer templates needed on day one. Deploy production edge
before uploading the production iOS build to external TestFlight.

## Optional GitHub mirror design

A future opt-in mirror would store a GitHub repository URL, branch and path per account. It would encrypt the per-repository deploy token with AES-GCM using a Worker secret, a fresh nonce and the user ID as authenticated data. A fine-grained GitHub token with Contents write access to the selected private repository would serve as the deploy token.

After a successful R2 export, a retryable job would read the latest export and use the GitHub Contents API at `api.github.com` to fetch and update the configured path. It would compare file bytes to avoid duplicate commits and supply the current blob SHA on updates so a concurrent edit fails safely. Failures would be logged without file contents or credentials and retried independently of the backup alarm. Disabling the mirror or deleting the account would remove its stored credentials. The mirrored file and its commit history would remain under the repository owner's control. M7 ships the R2 backup and HTTP download. The mirror is a design for a later release.

### Incoming email

Set up Cloudflare as the receiving MX for `INGEST_DOMAIN` and route incoming addresses on that domain to the Worker. Each message is limited to 512 KiB. The Worker accepts manual forwards from a verified account address, auto-forwarded bank alerts from an allowlisted sender domain, and Gmail forwarding confirmations. It reads the header block once, and DKIM and the MIME parser both use that reading. A message whose header block parsers could split differently is rejected: a header block over 64 KiB, a field name with whitespace, a line that is neither a field nor a fold, or a second From, To, Subject, Date, Message-ID, Content-Type or similar field. Each message needs a DKIM signature that the Worker verifies over the raw message. The signature must cover the From field, and its signing domain (`d=`) must share the From address's registrable domain under the Public Suffix List (ICANN and private rules, via a pinned `tldts`). The Worker fetches DKIM keys from `cloudflare-dns.com` over DNS-over-HTTPS. It checks each answer against its question, follows CNAME chains, and caches for the shortest TTL in the chain. Missing keys are cached for the SOA minimum, at most five minutes. If a lookup fails, the handler throws, so Cloudflare returns a temporary SMTP error and the sender retries. `Authentication-Results` headers, including the one Cloudflare adds, are logged, never trusted. Accepted mail creates an entry only when one aligned signature also signs Subject, Content-Type and Content-Transfer-Encoding. "Signs" means that the signature covers the field or, when the field is absent, lists it in `h=`, which signs its absence. A top-level Content-Transfer-Encoding may stay unsigned under a signed `multipart/*` Content-Type with a usable boundary, because each part's encoding is inside the signed body. Date must be signed too unless a signed Message-ID keys deduplication. An unsigned Message-ID or Date is withheld from the parser. For a bank alert, the same signature must also cover a To or Cc that names one of the user's verified addresses. Gmail addresses match regardless of dots, a `+tag` or `googlemail.com`. Add the address your bank sends alerts to as a verified address. Other accepted mail waits in the inbox for review (`dkim_coverage` or `unverified_recipient`), and reparsing keeps it there. Reparsing also holds mail that an earlier version of these rules admitted (`legacy_intake`). Per token and hour, the Worker tempfails deliveries past 3,000 attempts or 100 uncached key lookups. Rejected mail has its own budget. The ledger counts each distinct authenticated message once. The first 200 per token and hour enter normal parsing, and the rest go to the inbox for review. Authenticated mail is never bounced: past a ceiling of 1,000 an hour it is still listed for review, but its encrypted raw copy is not kept, so it cannot be reparsed. A verified sender can forward a single attached email. The parser ignores other attachments. [Cloudflare Email Routing Workers API](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)

**Known limitations of email intake, pending real bank samples.** These cases fail closed into review, never into a ledger entry:
- Signers that leave To unsigned send every alert to review as `unverified_recipient`. Microsoft 365's commonly observed default `h=` (From, Date, Subject, Message-ID, Content-Type, MIME-Version) is one.
- Signers that sign neither Date nor Message-ID, such as SendGrid's commonly observed `h=`, send alerts to review as `dkim_coverage`.
- So do signers that leave Content-Transfer-Encoding unsigned on a single-part alert.

Capture real alerts from the target banks before launch and adjust the rules from them.

Account hints identify an open source account. The core checks category rules, merchant aliases and confirmed payee history before falling back to `Expenses:Uncategorized`. Successful entries sync as drafts. The matcher may merge one into the matching manual entry, or settle a hold with it; the result stays a draft unless the manual entry was already confirmed. Unparsed notices and ledger-rule failures appear in the inbox. Only the synthetic Example Bank format is bundled. [Issuer template checklist](crates/peanut-core/templates/README.md)

To opt into temporary raw MIME storage, set the `RAW_EMAIL_KEY` Worker secret to an unpadded base64url encoding of 32 random bytes. The Worker stores AES-GCM ciphertext with a key ID under `users/<user_id>/emails/`. During key rotation, move previous keys to `RAW_EMAIL_PREVIOUS_KEYS` as a JSON array of base64url strings and retain them until their objects expire. The ledger alarm deletes raw MIME after 14 days and runs backups on the same alarm. An earlier backup runs first and reschedules any remaining expiry. Leave `RAW_EMAIL_KEY` unset to disable new raw storage.

## Build and start a ledger

Build with the pinned Rust toolchain and a C compiler for the bundled SQLite
library. To use a newer installed stable toolchain for a command, run
`cargo +stable build --release --locked` or `cargo +stable test --workspace --locked`.

```sh
cargo build --release --locked
export PATH="$PWD/target/release:$PATH"
umask 077
export PEANUT_DB="$PWD/ledger.db"
peanut-count init
```

The installed executable needs neither Rust nor an external SQLite library.
For a statically linked Linux build, build on Alpine with Rust and the
`build-base` package installed. Pass `--db PATH` or set `PEANUT_DB` to select a ledger.

## Record entries and investments

Pipe one JSON directive to `add`. Keep all amounts in decimal strings. The
returned UUID identifies the entry. To retry the same request on the same local
database, supply a UUID with `add --id UUID` on the first attempt and reuse it.

```sh
peanut-count add <<'JSON'
{"type":"open","date":"2026-01-01","account":"Assets:Brokerage","currencies":["ACME"],"booking":"FIFO"}
JSON
peanut-count add <<'JSON'
{"type":"open","date":"2026-01-01","account":"Assets:Cash","currencies":["USD"]}
JSON
peanut-count add <<'JSON'
{"type":"open","date":"2026-01-01","account":"Income:Capital-Gains","currencies":["USD"]}
JSON
peanut-count add <<'JSON'
{
  "type": "transaction", "date": "2026-01-10", "narration": "Buy ACME",
  "postings": [
    {"account":"Assets:Brokerage","units":{"number":"1.5","currency":"ACME"},"cost":{"number":"100","currency":"USD"}},
    {"account":"Assets:Cash","units":{"number":"-150","currency":"USD"}}
  ]
}
JSON
peanut-count add <<'JSON'
{
  "type": "transaction", "date": "2026-02-10", "narration": "Sell ACME",
  "postings": [
    {"account":"Assets:Brokerage","units":{"number":"-0.5","currency":"ACME"},"sell":true,"price":{"number":"120","currency":"USD"}},
    {"account":"Assets:Cash","units":{"number":"60","currency":"USD"}},
    {"account":"Income:Capital-Gains","units":{"number":"-10","currency":"USD"}}
  ]
}
JSON
peanut-count report holdings
peanut-count report gains
peanut-count report transactions --account Assets:Brokerage
peanut-count report trial-balance
```

`cost` and `price` are per unit. An acquisition creates a lot. A sale can
span several lots, and you can provide `lot` from the holdings report to
select one explicitly. Accounts use `STRICT` booking by default. It accepts
an unambiguous lot or a sale of every eligible unit. `FIFO` books the oldest
lots first. The booking is stored with the entry, so future backdated entries
and sync cannot silently select a different lot. The gains report shows gross
realized gains per lot in the cost currency. Record fees separately. The
trial balance uses posting weights, and the balances report shows units.

Additional directives use the same `add` command.

| Type | Fields besides `type` and `date` |
| --- | --- |
| `close` | `account` |
| `commodity` | `currency` |
| `balance` | `account`, `amount` (checked at the start of the date, including descendants) |
| `price` | `currency`, `amount` (quote for one unit of the commodity) |
| `reverse` | `target` (original transaction UUID) |
| `budget` | `account`, `period` (`daily`, `weekly`, `monthly`, `quarterly` or `yearly`), `amount` |

Transactions can also include a `payee`, a `flag` (`*`, the default, or `!`
for a draft), `tags`, `links`, and string `meta` values. Tags and links use
letters, digits, `-`, `_`, `/` and `.`. Metadata keys start with a lowercase
letter and have at least two characters. Budgets export as native Fava
`custom "budget"` directives with an `operating_currency` option for each
budget currency. Fava reads budgets through its built-in parser. Only confirmed (`*`) transactions can be
reversed, each once, and a confirmed transaction cannot carry
`possible_duplicate_of` metadata. To replace a draft transaction or budget,
run `peanut-count amend UUID < replacement.json` with the complete replacement
directive. Use `peanut-count void UUID` to remove a draft or budget from the
active ledger. A reversal uses opposite postings and the same lots. Reversing a purchase requires enough units in that lot.
The supported investment workflow covers long lots acquired at a positive
cost and sold in the cost currency. Beancount plugins, lot transfers, short
selling with cost basis, and BQL are outside this release.

```sh
peanut-count export > ledger.beancount
bean-check ledger.beancount
fava ledger.beancount
```

The exporter includes booked costs and lot labels, and checks that the data
fits a conservative bound for Beancount's decimal precision. Reports and export include valid pending
local entries. Export stops when unresolved sync conflicts would leave entries
out. The SQLite file remains the ledger, and `bean-check` is optional
verification of the exported file.

## Syncing with the edge service

Set `PEANUT_SYNC_URL` to the HTTPS origin of your edge service, or pass the
origin as `--url`. For local development you can use a loopback HTTP origin.

```sh
export PEANUT_SYNC_URL=https://ledger.example.com
peanut-count --db client.db init
peanut-count --db client.db login --email you@example.com
peanut-count --db client.db sync
peanut-count --db client.db status
```

Keep the login command open and paste the link from your email into its prompt.
That command holds the verifier needed to redeem the link. For a local Worker,
take the link from the email Wrangler writes under `services/edge/.wrangler/tmp/email/`.
On Unix the CLI writes the session to `client.db.sync.json` with permissions
`0600`. It rotates the refresh token automatically when the access token is
rejected. If refresh returns 401, run `login` again with the same account.
For CI, sign in with a test device and read `session.access_token` from its
`client.db.sync.json`. Pass the value as `PEANUT_SYNC_TOKEN` or `sync --token`.
These access tokens expire after 15 minutes. Token overrides use the supplied
token for that run and require a fresh value after expiration.

To download the edge's current ledger without syncing local changes, run
`peanut-count --db client.db export --remote > ledger.beancount`. This reads
the origin and session saved by `login` for that database and uses the same
refresh flow as `sync`. The download includes the directives committed at the edge.

Sync a fresh database before adding entries that use the edge's default
accounts, `Assets:Cash` and `Expenses:Uncategorized`. Each sync pulls from its
saved cursor, submits queued operations and pulls again. If two devices submit
incompatible changes, the rejected operation stays in `status` with its
code and reason. `sync` exits unsuccessfully while conflicts remain. Use
`retry-pending UUID` to move the same operation to the end of the queue after a
temporary failure or after fixing a dependency. Use `discard-pending UUID` to
withdraw a rejected operation and record a corrected one. If the edge already has a different
operation with the same ID, the replacement needs a new ID. Correct a
confirmed transaction with a reversal.

An existing CLI database upgrades on first open. Its saved entries and their
IDs become local operations eligible to upload, and its edge cursor starts at
zero. Back up the local database and sync a device that holds the full history
you want to migrate. If you followed the offline example above, the old ledger
already opened `Assets:Cash` and the edge rejects that opening as a duplicate.
The conflict blocks `export` and new `mobile-serve` statement imports for that
database. Check `status` and verify that the edge account's date, currencies
and booking policy suit your transactions before using `discard-pending UUID`
on the old opening. Discarding it keeps the edge's provisioned account settings,
including its currencies and booking policy.

## MCP server

```sh
export PEANUT_MCP_TOKEN="$(openssl rand -hex 32)"
peanut-count --db server.db serve
```

Configure your MCP client for Streamable HTTP at
`http://127.0.0.1:8765/mcp` with `Authorization: Bearer <token>`. The
endpoint exposes paged tools for accounts, balances, transactions, holdings,
gains, and prices. Pass `--allow-write` to expose `add_entry`, which takes
a caller-generated `request_id` UUID and the same `entry` object as the CLI.
Reuse the request ID when retrying against the same server. Reports include
the count of conflicting pending entries excluded from the visible ledger.

The process binds to loopback. Use a TLS reverse proxy for remote clients
that can send a configured bearer token. Add the public hostname with
`--allow-host` if the proxy preserves it. Requests from browser origins are
rejected. This server uses a configured bearer token, so connect from an MCP
client that supports custom authorization headers.

## Mobile accounts and statement sync

The iOS client keeps an encrypted ledger on the device by default. It
contacts a server only after the user signs in, with a passkey or an emailed
link, and then syncs ops through the [edge service](#edge-service). See the
[iOS setup guide](apps/ios/README.md) for sign-in, sync and the share and
import flow.

`peanut-count mobile-serve` is the username-and-password statement API used
by iOS builds before the edge service. Current builds don't use it. To keep
serving older builds, start it with a private data directory:

```sh
umask 077
peanut-count mobile-serve --data ./mobile-data
```

Expose the loopback listener at port 8766 behind an HTTPS reverse proxy, with
login and signup rate limits. Each account has an isolated SQLite ledger,
which `--db mobile-data/<ledger-id>.db` opens with the CLI to report on it,
export it, or sync it with the edge service.

## Verification

```sh
cargo test --workspace --locked
# With upstream bean-check on PATH (uv tool install --python 3.13 beancount==3.2.3).
cargo test --locked -p peanut-core beancount_accepts -- --ignored
# The smoke script uses uv to install its pinned Beancount and Fava dependencies.
cargo test --locked -p peanut-core fava_accepts -- --ignored
npx turbo run test --filter=@peanut/core-wasm
```

Build just the WASM module with `npm run build -w @peanut/core-wasm`. The
package exports the TypeScript loader as `@peanut/core-wasm` and the compiled
module as `@peanut/core-wasm/peanut_core.wasm`.

Run the CLI integration test with the edge workspace tests. This builds the
Rust CLI and starts Wrangler locally on an available port.

```sh
PEANUT_TEST_EDGE_CLI=1 npx turbo run test --filter=peanut-count-edge
```
