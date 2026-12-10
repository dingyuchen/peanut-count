# Peanut Count for iOS

The iOS app is built with React Native and Expo. It receives PDFs through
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

## Import a statement

1. Open the app. It starts with an encrypted ledger on the device. No account is needed.
2. Share a PDF from Files or another app to **Peanut Count**. You can also choose a PDF from inside the app.
3. Enter the account shown on the statement, its currency, and the date format.
4. Review the imported rows. Edit the proposed counter-accounts or exclude rows, then choose **Add transactions**.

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

The app uses Drizzle's `sqlite-proxy` driver because the Expo driver in
drizzle-orm 0.45 is synchronous. Drizzle 1.0 adds an async Expo driver. Switch
to it once 1.0 is stable; `src/db/client.ts` notes what to replace and what to
keep.

## Sync

Sync is optional and off by default. Without an account, the app never
contacts a server. To turn on sync, tap **Sync** and sign in or create an
account. See the [server setup guide](../../README.md#mobile-accounts-and-statement-sync).
An account-backed import is written locally first and queued for upload if
the server is unreachable. Use **Sync now** in **Account**, or pull down on
the ledger, to retry or pull from other devices. The device-only ledger stays separate from account-backed ledgers.
Signing up does not upload existing local-only imports.

## Development

The app is written in TypeScript. `npm run typecheck` checks the types, and
`npm test` runs the parser, spending, and storage tests with Node's built-in type
stripping (Node 24 or later). The storage tests run the real queries against
`node:sqlite` through test doubles in `tests/support/`.
