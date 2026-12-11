# Peanut Count for iOS

The iOS app is built with React Native and Expo. It records transactions,
imports PDF statements, reviews entries made from forwarded bank emails, and
tracks budgets. It works fully offline and syncs through the
[edge service](../../services/edge) once you sign in. It receives PDFs through
the iOS Share Sheet and uses PDFKit to extract selectable text on-device.
The source PDF is never sent to the sync server.

## Build

Install Xcode, CocoaPods, Node.js 26 LTS, and npm 11.21.3. Install dependencies
from the repository root, then switch to the iOS app directory.

```sh
npm ci
cd apps/ios
npx expo prebuild --platform ios
npm run ios
```

If you installed dependencies or generated the iOS project before the npm
workspace migration, save any manual native changes and delete
`apps/ios/node_modules` and `apps/ios/ios`. Then run the following from the
repository root to regenerate the pods and Share Extension references for the
hoisted install. Use the same clean prebuild when regenerating native files.

```sh
npm ci
cd apps/ios
npx expo prebuild --clean --platform ios
npm run ios
```

The app and its Share Extension require a native build. For a physical
device, assign both targets to your Apple development team and register
the App Group `group.org.peanutcount.ios`. Generated native files are
ignored. Change `app.json` to configure the app and the Share Extension.
Expo's share-to-app handoff is experimental on iOS. Use the in-app file
picker if the Share Sheet does not open Peanut Count.
[Expo Sharing documentation](https://docs.expo.dev/versions/v56.0.0/sdk/sharing/).

### Server and domain

`app.config.js` adds the `webcredentials:` and `applinks:` associated domains
for the edge's `APP_DOMAIN`, which is the passkey relying party and the host
of magic-link universal links. Set it, and optionally a different sync server,
when building:

```sh
EXPO_PUBLIC_APP_DOMAIN=ledger.example.org npx expo prebuild --clean --platform ios
EXPO_PUBLIC_SERVER_URL=http://127.0.0.1:8787 npm run ios   # wrangler dev
```

The default is the edge's placeholder, `ledger.example.com`. The domain's
`/.well-known/apple-app-site-association` (served by the edge from
`APPLE_APP_ID`) must name the app's team and bundle ID. Passkeys need the
associated domain and a signed build; in the simulator and against
`wrangler dev`, sign in with an emailed link instead. The server address can
also be changed under **Settings › Server** before signing in. Plain HTTP is
accepted only for `localhost` and `127.0.0.1`.

`modules/passkey` is a local Expo module that creates and uses platform
passkeys with `ASAuthorizationPlatformPublicKeyCredentialProvider`. It takes
the WebAuthn options JSON from the edge and returns the credential in the
JSON form the edge verifies.

## Distribution

1. Join the Apple Developer Program. Register each explicit app ID with
   **Associated Domains** and **App Groups** enabled.

   | EAS profile | App bundle ID | App Group | Distribution |
   | --- | --- | --- | --- |
   | `development` | `org.peanutcount.ios.dev` | `group.org.peanutcount.ios.dev` | Simulator |
   | `preview` | `org.peanutcount.ios.staging` | `group.org.peanutcount.ios.staging` | Internal TestFlight |
   | `production` | `org.peanutcount.ios` | `group.org.peanutcount.ios` | External TestFlight, then App Store |

   Register each share extension app ID by appending
   `.expo-sharing-extension` to the host bundle ID. Enable its host app
   group. The Expo Sharing plugin generates the extension target and
   provisions the app-group entitlement in both targets. Passkeys and
   magic-link universal links run in the host app, so enable Associated
   Domains on the host app ID and use the host app ID in the edge's
   `APPLE_APP_ID`. In App Store Connect, create one app record each for
   staging and production.

2. In [eas.json](eas.json), replace the example domains with the matching
   Worker app hosts. The development profile defaults to staging sync.
   Set its `EXPO_PUBLIC_SERVER_URL` to your local Worker URL to test on a
   simulator. A staging AASA file authorizes the staging bundle ID, so use
   the preview build to test staging passkeys and universal links. Fill in
   the Apple Developer Team ID and each record's numeric App Store Connect
   Apple ID under `submit`. Check the resolved config from `apps/ios`.

   ```sh
   for variant in development staging production; do
     APP_VARIANT="$variant" npx expo config --type public
   done
   ```

3. Install the EAS CLI and sign in. From `apps/ios`, link the app to your
   Expo project and use EAS to manage signing for the host and extension.
   The production and staging targets can sit side by side on a device.

   ```sh
   eas login
   eas init
   eas build --platform ios --profile preview
   eas submit --platform ios --profile preview
   ```

   Select the completed preview build when prompted. In App Store Connect,
   add it to an internal TestFlight group. Verify passkey or magic-link
   sign-in, offline entry and sync against staging.
   [Expo iOS submission guide](https://docs.expo.dev/submit/ios/)

4. Use a tested `main` commit for the next preview build. For production,
   release the edge first and build from the tested `ios-v*` tag after
   the iOS flow recordings pass. Run the build and submit commands with
   `--profile production` and select that completed build. Complete
   TestFlight beta review and add external testers in App Store Connect.
   Bump the user-facing version in `app.json` for the release. EAS increments
   the store build number independently.

## Import a statement

1. Open the app. It starts with an encrypted ledger on the device. No account is needed.
2. Share a PDF from Files or another app to **Peanut Count**. You can also choose a PDF from inside the app.
3. Enter the account shown on the statement, its currency, and the date format.
4. Review the imported rows. Edit the proposed counter-accounts or exclude rows, then choose **Add transactions**.

Imported rows become ordinary transactions in the op log, tagged with the
statement's fingerprint, and sync like any other entry. The rows' ops and the
fingerprint are written in one transaction, so a PDF is imported fully or not
at all, even if the app is killed part way.

Statements imported by earlier builds stay where they were: the ledger kept
without an account, and one ledger per account of the old sync server, with
their upload state. At the first sign-in the app asks which of these belong to
the account; only those are added (and so uploaded). The others are listed in
**Settings** under **Earlier ledgers**, where they can be added later. Copies
of one PDF with different rows are not picked silently: **Review** shows them
side by side to keep one. A statement whose rows fail the checks is listed
with the reason and **Try again**.

The parser handles single-line text rows with a full date, description, and
a two-decimal amount. Amounts need an explicit sign, parentheses for
negative values, or a `CR`/`DR` marker. A `Date … Amount Balance` header
also allows a trailing running balance. Use the signed change to your
asset or liability account when checking a preview. The parser reports
dated lines it could not read. Scans, multiline transactions, and separate
debit and credit columns are outside the supported formats.

Imports use exact decimal strings and add equal and opposite postings to
the statement account and the reviewed counter-account. The file fingerprint
prevents reimporting the same PDF into one ledger. Overlapping date ranges
across different files still need review.

## Storage

The ledger is stored with SQLCipher (AES-256), which `app.json` enables
through the `expo-sqlite` plugin. On first launch the app generates a
random 256-bit key and keeps it in the iOS Keychain. The app refuses to
open the ledger if the build lacks SQLCipher, so it never writes a
plaintext database. On first launch, a build with encryption copies any
plaintext `peanut-count.sqlite3` from an earlier build into the encrypted
`ledger.sqlite3` and deletes the plaintext file.

The Keychain item is readable after the first unlock and moves to a new
device only through an encrypted backup. If the key is missing, the app
cannot read the ledger and offers to erase it. Copies of statement PDFs
in the app's caches or temporary folder are deleted after their text is read.

Queries go through [Drizzle ORM](https://orm.drizzle.team/) on expo-sqlite's
async API, so they run on a background thread and never block the JavaScript
thread. `src/db/client.ts` runs all queries on the one keyed connection, one at
a time, and holds it for the length of a transaction. The tables are defined
in `src/db/schema.ts`. After changing the schema, run
`npm run db:generate` to add a migration under `drizzle/`. The app applies
pending migrations when it opens the ledger. The first migration uses
`CREATE TABLE IF NOT EXISTS` so it adopts ledgers created before Drizzle.

The op log is the `ops` table: each op's body, its server sequence once
synced, and its state (`pending`, `synced` or `conflict`). `directives` and
`postings` are the ledger the app shows, rebuilt from synced ops and the
pending ops that still apply. `cursors` keeps `last_synced_seq`.

The app uses Drizzle's `sqlite-proxy` driver because the Expo driver in
drizzle-orm 0.45 is synchronous. Drizzle 1.0 adds an async Expo driver. Switch
to it once 1.0 is stable; `src/db/client.ts` notes what to replace and what to
keep.

## Ledger, review and budgets

- **Ledger** lists transactions by month under the spending chart. **Add
  transaction** records an amount, payee, category and source account in a
  few taps, offline too. Accounts that are not open yet are opened for you.
  Entries waiting for review show a dot; tap one to edit it. A confirmed
  entry is cancelled by reversing it.
- **Review** collects draft (`!`) entries to confirm, edit or void
  (an entry the server merged automatically stays a draft until you confirm
  it; voiding it after an edit brings the absorbed email back);
  possible duplicates, with **Merge** (the email's details join your entry)
  or **Keep both**; forwarded emails the server could not read, to fill in;
  changes the server rejected, to edit, retry or discard; and copies of one
  statement PDF with different rows, to keep one.
- **Budgets** sets a weekly, monthly, quarterly or yearly amount for an
  expense category. A budget covers the category and every account under
  it. Confirmed spending and spending still to review are shown separately.
- **Activity** lists merges, automatic ones included, each with **Undo**,
  which queues an `unmerge` and restores both entries exactly. The server's
  own undo bodies are queued exactly as served, so it can refuse a stale one.
- **Settings** shows the sync status and **Sync now**, the inbound address
  for forwarded bank emails (copy or replace it), the Gmail forwarding
  confirmation code, the bank sender allowlist, card-to-account hints,
  category rules and the auto-merge switch.

## Sync

Sync is optional and off by default. Without an account, the app never
contacts a server. To turn it on, open **Settings** and sign in with a
passkey, or request a sign-in link by email and open it on the same iPhone.
The link only works with the PKCE verifier this iPhone keeps for 15 minutes,
so a link requested elsewhere is refused. If Mail opens it in Safari, copy it
and paste it into **Settings**. Tokens are kept in the Keychain; the access
token is refreshed before it expires, and a refused refresh asks you to sign
in again without touching the ledger.

Every change is an op (OPS.md in `crates/peanut-core`) with a UUIDv7 id.
`src/ops.ts` is the only place that builds and reads op bodies. Ops are
checked on the device first (account and amount grammar, open accounts,
per-currency balance, and the op target rules) by a TypeScript port of the
core's checks. The server stays authoritative. The shared fixture
`crates/peanut-core/fixtures/client-checks.json` holds both to the same
answers. A change is saved at once and shown with **Not synced** until the
server accepts it.

`src/sync/engine.ts` syncs when the app comes to the foreground, two seconds
after a change, on **Sync now** and on pull-to-refresh. Each round pulls every
page since the last synced sequence, replays the pending outbox on top (ops
that no longer apply become conflicts in **Review**), pushes the outbox in
chunks of at most 500 ops and 2 MiB, and pulls again to pick up the server's
annotations and other devices' ops. A push whose response was lost is retried
with the same op ids. Offline, changes wait in the outbox.

- A round belongs to one sign-in and one ledger. Signing out, signing in as
  someone else, or erasing the ledger cancels the round in flight. It sends
  nothing more and stores nothing it receives. The same holds for a token
  refresh: a late answer neither brings back a session nor ends the next one.
- An accepted op stays staged in the outbox, with its sequence number, until
  the pull that reaches it. Committed ops are folded in order. If one cannot
  be read (a newer op format), the ledger keeps its last good state, and sync
  and edits pause with a message naming the op.
- A failed round is retried after 2 s, doubling up to 5 minutes, with jitter,
  or after the server's `Retry-After`. That covers offline, 408, 429 and 5xx.
  A 409 or any other 4xx stops sync and is shown. Automatic sync is then held
  for that session: edits stay in the outbox, and neither the foreground nor
  the network coming back sends them. **Sync now** or a new sign-in resumes
  sync. When the network comes back (`expo-network`) after a transient
  failure, the app retries at once.
- When the server asks clients to wait (a 429, or any `Retry-After`), that
  time is kept apart from the backoff. No automatic trigger goes before it:
  not an edit, the network coming back, or the app coming to the foreground.
  Only **Sync now** does.

The on-device ledger belongs to the first account it syncs with. Signing in
to another account offers to erase it first.

### Try it against `wrangler dev`

1. Start the edge service as its README describes and note the port.
2. Build with `EXPO_PUBLIC_SERVER_URL=http://127.0.0.1:8787` and run it in
   the simulator.
3. In **Settings**, request a sign-in link. Copy the link from the newest file
   in `services/edge/.wrangler/tmp/email/`, paste it, and sign in.
4. Add a transaction. It syncs within seconds; `GET /v1/export.beancount`
   shows it.

`tests/edge.test.ts` runs the same client code against a running Worker
without the simulator. Two devices sign in with emailed links, and one works
in airplane mode. When it reconnects, the edge's matcher merges a card alert
into the matching draft and leaves it a draft. The other device undoes the
merge from Activity, pushing the served undo byte for byte, and then merges
the pair itself, which confirms the entry. It is skipped unless
`PEANUT_EDGE_URL` is set. On a fresh `--persist-to` directory, apply the D1
migrations first (`npx wrangler d1 migrations apply peanut-registry --local`).

```sh
cd apps/ios
PEANUT_EDGE_URL=http://127.0.0.1:8787 npm test -- tests/edge.test.ts
```

It reads the links from `services/edge/.wrangler/tmp/email/` (override with
`PEANUT_EDGE_MAIL`).

The inbox, settings and activity screens use the edge's C4 API. A server
without it answers 404, and the screens say email ingestion isn't available.
A filled-in email is resolved on the server only after its entry has synced
(the edge answers 409 `stale_target` until then). The resolution is stored
with the entry's create, in the same transaction, with the fields that create
records. It is sent once, after the sync that pushes the entry. The edge
keeps the first resolve of an email, so a later edit of the entry is an
ordinary amend and is never sent as a second resolve. If the create is
rejected and corrected, the resolution follows the corrected create. If the
change is discarded, the email is back in the inbox. Any other refusal (a
different 409, or a 4xx other than 408 and 429) is shown in **Review** with
**Try again**.

The inbox, activity, settings and resolutions belong to one sign-in. Their
calls use the same credential generation as sync. The resolutions stored in
the ledger are shown, sent, retried or dismissed only once sync has started
for the account, which confirms the ledger is its own. Once the account signs
out or another signs in, nothing more is sent in its name, late answers are
dropped, and the screens start empty for the next account. At the first
sign-in, choosing which earlier ledgers to link records the choices with the
account and binds the ledger to it in one write, before anything is
converted. An interrupted conversion resumes for that account only. A Save tapped
twice records one entry. Inbox and activity lists longer than 20 pages show
**Load more**. To try email matching: forward a card alert for an amount you
also entered on the iPhone to the inbound address and sync. The alert appears
merged under **Activity**, and **Undo** splits it back into a draft in
**Review**.

## Development

The app is written in TypeScript. `npm run typecheck` checks the types, and
`npm test` runs the tests with Node's built-in type stripping (Node 24 or
later): parser, spending and storage, the op log and its checks, budget
rollups, the shared client-checks fixture, sign-in, and the sync engine
against a fake edge server (`tests/support/fake-server.ts`), including an
offline-then-online scenario. The fake server runs the real matcher from the
core's WASM build (`@peanut/core-wasm`, built by `npm run build` there or by
turbo), and `tests/edge-bodies.test.ts` checks that the client reads every
body the edge emits and agrees with the core on the resulting rows.
`tests/account-edge.test.ts` runs the real edge Worker in Miniflare
(`tests/support/edge-worker.ts` bundles `services/edge` with its wrangler and
delivers DKIM-signed mail through its email handler). It covers the C4
resolve and account switches against the real endpoints. It needs
`services/edge`'s dependencies installed. The tests run the real queries
against `node:sqlite` through test doubles in `tests/support/`.
