# Ledger ops (body format 2)

The ledger is an append-only log of ops. Each op is stored as `{ "op_id", "body" }`
and gets a `seq` when the server commits it. This file defines `body`. It is the
contract between `peanut-core`, the edge `UserLedger` Durable Object, the iOS client
and the CLI. The Rust types are in [src/ops.rs](src/ops.rs) and
[src/ledger.rs](src/ledger.rs).

- `op_id` is a nonempty string without control characters (UUIDv7 from clients) and is
  unique in a ledger.
- A `create` op adds one directive whose id is the op's `op_id`. Other ops refer to
  directives by that id. `unmerge` refers to the `op_id` of a `merge` op.
- Ops apply in `seq` order. Directive dates decide the ledger order: Beancount
  semantics such as balance assertions follow dates, not `seq`.

## Format versions

`peanut_core::FORMAT` and the WASM `version` function report `2`. The CLI and edge
write format 2 bodies and can still replay format 1 bodies.

| Format | Body |
| --- | --- |
| 1 | A bare entry, e.g. `{"type": "open", ...}`. Every v1 body is a create. |
| 2 | An op object with an `op` key, e.g. `{"op": "void", "target": "..."}`. |

**Telling them apart:** a body that is a JSON object with an `op` key is format 2.
Anything else is read as a format 1 entry, which means `{"op": "create", "entry": <body>}`.
Entries never have an `op` field, so the rule is unambiguous. A body with both `op` and
`type` keys is a `schema` error.

Readers accept both formats everywhere, including in history. Writers always emit the
canonical format 2 body that `ledger.apply` returns, so the Durable Object never stores
format 1 bodies. A format 1 entry reads with format 2 defaults: `flag` `*` and no tags,
links or metadata. Canonical JSON omits those defaults, so a format 1 entry keeps its
exact bytes inside `create.entry`:

```json
{"type":"transaction","date":"2026-01-02","payee":"Café","narration":"Flat white","postings":[...]}
```

becomes

```json
{"op":"create","entry":{"type":"transaction","date":"2026-01-02","payee":"Café","narration":"Flat white","postings":[...]}}
```

## Entries

Entry types and their fields are those of format 1 (`open`, `close`, `commodity`,
`transaction`, `balance`, `price` and `reverse`; see the README), plus the following.

### Transaction additions

```json
{
  "type": "transaction",
  "date": "2026-01-05",
  "flag": "!",
  "payee": "Blue Bottle",
  "narration": "Coffee",
  "tags": ["coffee"],
  "links": ["email-8f3a1c"],
  "meta": {"source": "email", "card_last4": "4242"},
  "postings": [
    {"account": "Liabilities:Card", "units": {"number": "-4.50", "currency": "SGD"}},
    {"account": "Expenses:Coffee", "units": {"number": "4.50", "currency": "SGD"}}
  ]
}
```

| Field | Default | Rule |
| --- | --- | --- |
| `flag` | `"*"` | `"*"` (confirmed) or `"!"` (draft). Omitted from canonical JSON when `"*"`. |
| `tags` | `[]` | Distinct, nonempty, characters `A-Z a-z 0-9 - _ / .` only (Beancount's tag grammar). |
| `links` | `[]` | Same rule as tags. |
| `meta` | `{}` | String to string. Keys match `[a-z][A-Za-z0-9_-]+` (at least two characters) and are not `filename` or `lineno`, which Beancount sets itself. Values follow the narration rule: at most 4096 bytes, no control characters. Keys are kept sorted. |

Violations are `invariant` errors. Unknown fields are `schema` errors.

### Budget

```json
{
  "type": "budget", "date": "2026-01-01", "account": "Expenses:Coffee",
  "period": "monthly", "amount": {"number": "80.00", "currency": "SGD"}
}
```

`period` is one of `daily`, `weekly`, `monthly`, `quarterly`, `yearly`. The account
must be open on `date` and allow the currency. The budget is valid until the account's
next budget, as in Fava.

## Ops

### `create`

```json
{"op": "create", "entry": {"type": "transaction", "...": "..."}}
{"op": "create", "entry": {"type": "budget", "date": "2026-01-01", "account": "Expenses:Coffee", "period": "monthly", "amount": {"number": "80", "currency": "SGD"}}}
{"op": "create", "entry": {"type": "reverse", "date": "2026-01-09", "target": "<directive id>"}}
```

Adds a directive. A `reverse` entry's target must be an active confirmed (`*`)
transaction that is not a reversal and has not been reversed. Drafts are voided or
amended, not reversed. A confirmed (`*`) transaction cannot carry
`possible_duplicate_of`: creating one fails with `invariant`. Both rules are ledger
rules too, so every path that builds a ledger applies them, including the CLI and
edge. The canonical body holds the booked entry: sales name their lots.

### `amend`

```json
{"op": "amend", "target": "<directive id>", "entry": {"type": "transaction", "flag": "*", "...": "..."}}
```

Replaces a draft (`!`) transaction or a budget with `entry`. `entry` must be a
transaction or a budget (otherwise `schema`) of the same type as the target (otherwise
`invariant`). Everything may change: for a transaction the date, payee, narration,
tags, links, metadata, postings and flag. `flag: "*"` confirms the entry, after which
it is immutable. Confirming resolves the review, so it also removes
`possible_duplicate_of` from the entry. The canonical body holds the booked
replacement, without that key.

Budgets have no flag, so they stay amendable and voidable: a budget with a typo can
be corrected or removed. This extends PLAN §4.2, which allows amend and void on
drafts only.

### `void`

```json
{"op": "void", "target": "<directive id>"}
```

Marks a draft (`!`) transaction or a budget `voided`. Voided directives stay in the
log but leave balances, budgets, reports and export.

A draft can be the `keep` of a merge in effect: a merge that absorbed a hold leaves
`keep` a draft (see `merge` step 2).

- **Undo still possible:** while the latest merge keeping the target can still be
  undone, `void` fails with `invariant` ("unmerge first"). Undo is the way back.
- **Past Undo:** once that merge can no longer be undone (`keep` was amended), `void`
  ends every merge in effect that keeps the target:
  - each absorbed entry returns to `active` exactly as it was before its merge, so the
    email reappears for review;
  - the aliases those merges learned are forgotten;
  - the ended merges leave `merges`, and unmerging one gives `stale_target`.

`status_changes` lists the target `voided` first, then each absorbed entry `active`,
in merge order. This extends PLAN §4.2, which does not say how `void` affects merges.

Example: `keep` absorbed the hold `h` (merge `m1`) and was then amended. The void
`{"op": "void", "target": "keep"}` returns
`"status_changes": [{"id": "keep", "status": "voided"}, {"id": "h", "status": "active"}]`
and `"alias_changes": [{"pattern": "SQ *BLUE BOTTLE", "alias": null}]`.

### `merge`

```json
{"op": "merge", "keep": "<manual entry id>", "absorb": "<email entry id>"}
{"op": "merge", "keep": "<manual entry id>", "absorb": "<email entry id>", "auto": true}
```

`absorb` must be an active draft (`!`) transaction with `meta.source = "email"`.
`keep` must be a different active transaction with either flag that has not been
reversed. Merging into a reversed entry would hide the absorbed charge behind a net
zero, so it fails with `invariant`. `auto` defaults to
`false` and is omitted from canonical JSON when false. The matcher sets it on automatic
merges. Effects:

1. `absorb` becomes `merged` and leaves the ledger like a voided entry.
2. `keep` becomes confirmed (`*`), unless the merge is automatic or `absorb` is a hold.
   Only the user confirms an entry: with `auto: true`, `keep`'s flag is unchanged, so a
   draft `keep` (a manual draft or an email hold) stays a draft, with the absorbed
   details, for the user to review. When `absorb` is a hold
   (`absorb.meta.kind = "auth_hold"`), `keep`'s flag is unchanged and step 3
   gives it `kind: auth_hold`: a draft `keep` becomes a draft hold, which the settled
   alert later merges into (step 5). A user's merge of the settled alert confirms it.
   A `*` `keep` becomes a confirmed
   hold, whose amount is final. A draft hold is email-sourced, so a later merge may
   absorb it too. Such chained merges unwind latest first, like stacked ones.
3. `keep.meta` loses `possible_duplicate_of`, then takes every key of `absorb.meta`
   except `possible_duplicate_of` and `auto_merged`. Absorbed values win on conflicts.
   With `auto: true`, `keep.meta.auto_merged` is set to `"true"`.
4. `absorb.links` not already on `keep` are appended to `keep.links`. Tags, payee,
   narration and date stay as they are.
5. **Hold→settled:** when `keep.meta.kind` is `"auth_hold"`, `keep` is the hold and
   `absorb` the settled alert. `keep`'s postings keep their accounts and signs and take
   the magnitude of `absorb`'s first posting. If `absorb` has no `kind`, `keep`'s
   `kind` is removed. Both sides must have exactly two plain postings (no cost, price
   or lot) in the same currency and share an account whose postings have the same
   sign. A confirmed hold cannot change amount, so merging a different settled amount
   into a `*` hold fails with `invariant`. Other merges never change `keep`'s postings.
6. **Alias learning:** if `absorb.meta.bank_merchant` and `keep.payee` are nonempty,
   the merge learns the alias `bank_merchant → { payee, account }`. `account` is
   `keep`'s single posting account other than `absorb`'s first posting account (the
   email's source account), or `null` when there is no single such account.
   Automatic merges learn aliases too. Such an alias is provisional: it lasts while the
   merge is in effect, an `unmerge` forgets it (restoring any alias it shadowed), and it
   becomes permanent once the user confirms or edits `keep`, which ends the merge's
   undo, or simply leaves the merge in place. Because an automatic merge never confirms
   `keep` (step 2) and a hold settles automatically only when the bank texts match
   directly (see "Matcher"), a provisional alias can never confirm an entry or join
   two different merchants on its own.

Example. Before the merge, `manual-1` (a manual draft with a matcher hint) and
`email-1` are created by:

```json
{"op": "create", "entry": {"type": "transaction", "date": "2026-01-05", "flag": "!", "payee": "Blue Bottle", "narration": "Coffee",
  "meta": {"possible_duplicate_of": "email-1"}, "postings": ["<Liabilities:Card -4.50 SGD>", "<Expenses:Coffee 4.50 SGD>"]}}
{"op": "create", "entry": {"type": "transaction", "date": "2026-01-05", "flag": "!", "payee": "SQ *BLUE BOTTLE", "narration": "Card purchase",
  "links": ["email-8f3a1c"], "meta": {"source": "email", "bank_merchant": "SQ *BLUE BOTTLE", "kind": "purchase"},
  "postings": ["<Liabilities:Card -4.50 SGD>", "<Expenses:Uncategorized 4.50 SGD>"]}}
```

After `{"op": "merge", "keep": "manual-1", "absorb": "email-1", "auto": true}`, the kept
entry is:

```json
{"type": "transaction", "date": "2026-01-05", "payee": "Blue Bottle", "narration": "Coffee",
 "links": ["email-8f3a1c"],
 "meta": {"auto_merged": "true", "bank_merchant": "SQ *BLUE BOTTLE", "kind": "purchase", "source": "email"},
 "postings": ["<Liabilities:Card -4.50 SGD>", "<Expenses:Coffee 4.50 SGD>"]}
```

The merge learns `"SQ *BLUE BOTTLE" → {"payee": "Blue Bottle", "account": "Expenses:Coffee"}`.

### `unmerge`

```json
{"op": "unmerge", "merge_op": "<op_id of a merge op>"}
```

Undoes a merge exactly. `keep` returns to its pre-merge entry (flag, postings,
metadata and links), `absorb` returns to `active` as the same draft, and the merge's
alias is forgotten. The export and every materialized row are then byte-identical to
those before the merge.

Unmerge is rejected with `invariant` if `keep` changed after the merge:

- `keep` was kept in a later merge, or absorbed by one (a draft hold, see `merge`
  step 2). Undo that later merge first; stacked and chained merges unwind latest
  first.
- `keep` was amended or reversed. That is permanent: the merge can no longer be undone.

Only a merge that leaves `keep` a draft, one that absorbed a hold, allows an amend of
`keep` at all. While Undo is possible, such a `keep` cannot be voided ("unmerge
first"). After an amend, voiding it ends the merge and returns the absorbed email to
`active` (see `void`), so the email never disappears with it. Ledger validation still
applies. For example, a balance assertion that depends on a settled amount can block
undoing a hold→settled merge.

**For clients (M6):**

- After a hold-absorb merge, `undoable` turns false on any edit of `keep`. Offer Undo
  before the edit, for example when the user opens the draft to categorize it.
- Deleting such a draft is a `void`. Past Undo it brings the absorbed email back to the
  review inbox as its own draft, and the merge's Undo disappears from `merges`.

### `dismiss_duplicate`

```json
{"op": "dismiss_duplicate", "target": "<directive id>"}
```

Removes `possible_duplicate_of` from a draft (`!`) transaction that has it. Both
entries stay, and the target stays a draft.

## Target rules

Checks run in this order: body shape (`schema`), `op_id` uniqueness, target existence
(`stale_target`), target status (`merged`), then target kind and flag (`invariant`).
`merge` checks `keep == absorb` first, then `keep`, then `absorb`. Ledger rules
(balancing, open accounts, lots, balance assertions, Beancount export precision) run
last on the resulting ledger and fail with `invariant`.

| Target state | `amend` / `void` | `dismiss_duplicate` | `merge` keep | `merge` absorb | `reverse` |
| --- | --- | --- | --- | --- | --- |
| missing | `stale_target` | `stale_target` | `stale_target` | `stale_target` | `stale_target` |
| voided or merged | `merged` | `merged` | `merged` | `merged` | `merged` |
| `*` transaction | `invariant` | `invariant` | ok | `invariant` | ok |
| `*` transaction that was reversed | `invariant` | `invariant` | `invariant` | `invariant` | `invariant` |
| `!` transaction | ok, except `void` of the `keep` of a merge that can still be undone: `invariant` | ok with `possible_duplicate_of`, else `invariant` | ok | ok if `meta.source = "email"`, else `invariant` | `invariant` |
| budget | ok (`amend` with a budget) | `invariant` | `invariant` | `invariant` | `invariant` |
| other directive (open, close, balance, price, reversal, ...) | `invariant` | `invariant` | `invariant` | `invariant` | `invariant` |

This table extends PLAN §4.2 in three places:

- budgets accept `amend` and `void`;
- a reversed transaction cannot be the `keep` of a merge;
- `void` of a draft `keep` waits for Undo to lapse, then ends its merges.

| `unmerge` of | Result |
| --- | --- |
| an unknown op id | `stale_target` |
| an op that is not a merge | `invariant` |
| a merge already undone, or ended by a `void` of its `keep` | `stale_target` |
| a merge whose `keep` changed since | `invariant` |
| a merge in effect | ok |

## Error codes

| Code | Meaning |
| --- | --- |
| `schema` | Malformed body or `op_id`. |
| `stale_target` | The named directive or merge does not exist or is no longer in effect. |
| `merged` | The named directive was voided or merged. This is how a merge or amend that races a void or merge is rejected. |
| `invariant` | Any other op or ledger rule, including a duplicate `op_id` and a ledger that Beancount could not represent exactly. |

An error in committed history (the `ops` input) means the stored ledger is invalid. It
is reported as `invariant`, or `schema` for a malformed body, with the message prefixed
`op <op_id>: `.

## Reserved metadata keys

The core gives these keys meaning. All values are strings.

| Key | Set by | Meaning |
| --- | --- | --- |
| `source` | ingester | `"email"` marks an email-sourced entry, the only kind `merge` can absorb. Other values are free. |
| `kind` | ingester | Email notification kind: `purchase`, `refund`, `transfer`, `auth_hold` or `reversal`. `auth_hold` on `keep` makes a merge hold→settled. `auth_hold` on `absorb` leaves `keep`'s flag unchanged and makes `keep` a hold. |
| `bank_merchant` | ingester | The bank's merchant text. It is the pattern of the alias a merge learns. |
| `email_fingerprint`, `card_last4`, `extractor_id`, `confidence` | ingester | Email provenance, copied onto `keep` by a merge. |
| `possible_duplicate_of` | matcher | On a draft: the directive id it may duplicate, or several ids separated by commas. Cleared by `dismiss_duplicate` and by an `amend` that confirms the entry. A merge removes it from `keep` and never copies it from `absorb`. A confirmed transaction never carries it. |
| `auto_merged` | core | `"true"` on `keep` after a merge with `auto: true`. |

Email-sourced transactions are drafts (`!`), list the source (card or bank) posting
first, and carry the link `email-<short fingerprint>`.

Example matcher outputs:

```json
{"op": "create", "entry": {"type": "transaction", "flag": "!", "meta": {"possible_duplicate_of": "0190f1c2-...-a1,0190f1c2-...-b2", "source": "email", "...": "..."}, "...": "..."}}
{"op": "merge", "keep": "0190f1c2-...-a1", "absorb": "0190f1c3-...-c3", "auto": true}
{"op": "dismiss_duplicate", "target": "0190f1c3-...-c3"}
```

## Matcher

The matcher (`matcher.rs`, PLAN §7) decides how a `create` that is about to be
committed relates to the entries already in the ledger. It runs on both arrival
orders: when an email entry is created and when a device pushes a manual entry. It
never hides a purchase on a guess. A merge needs exactly one candidate, and that
candidate must meet every automatic criterion; anything less is a hint the user
reviews.

**Which creates are matched.** Only transactions. An email entry (`Source::Email`) must
be an email-sourced draft. A device entry (`Source::Device`) must not carry an email
(no `meta.source = "email"`, no `email-*` link) and must not already carry
`possible_duplicate_of`. Other creates, amends and every other op are committed
unchanged.

**Candidates.** Every other active transaction that passes all hard gates:

1. The dates are at most 3 days apart.
2. Both sides have a plain posting on the same source account: the email side's first
   posting, and the other side's single posting on that account. The two postings
   have the same currency, are nonzero and move money in the same direction.
3. The amounts are equal. A hold (`kind: auth_hold`) on either side allows a
   difference of up to 25% of the hold amount instead.
4. When both sides carry `meta.card_last4`, the values are equal. An account hint
   with an empty `card_last4` maps every card of a bank to one account, and alerts for
   different cards are different purchases.
5. The candidate has one of the relations below. Reversed entries, and ids containing
   a comma (which a hint could not name), are never candidates.

The relations:

| Incoming | Candidate | Relation | Merge if automatic |
| --- | --- | --- | --- |
| device entry | email-sourced draft that keeps no merge | `absorb` | `keep` = incoming, `absorb` = candidate |
| email | entry not linked to an email | `keep` | `keep` = candidate, `absorb` = incoming |
| settled email | hold linked to an email | `settle` | `keep` = hold, `absorb` = incoming |
| email | any other entry linked to an email | `duplicate` | never |

The email's `!` entry is always `absorb`; the manual entry or the hold is `keep`.

**Scoring.** `score = 0.5 × amount + 0.3 × merchant + 0.2 × (1 − days/4)`, rounded to
three decimals. `amount` is 1 when exact, and otherwise `1 − 2 × |difference| / hold
amount` within the hold tolerance. `merchant` is 1 when a learned alias links the two
sides (the alias for one side's `bank_merchant` names the other side's payee, or both
sides' aliases name one payee). Otherwise it is the direct similarity:

- Between a manual entry and an email, the best similarity between either side's
  payee (or narration, when there is no payee) and `bank_merchant`.
- Between two email entries (`settle`, `duplicate`), the descriptor similarity of the
  two `bank_merchant` texts alone: `similarity` without the 0.8 containment floor
  below. Both payees may come from the alias table, which can file different merchants
  under one payee ("Lunch"). A hold and its settlement, or two copies of one alert,
  carry one bank descriptor, so `SHELL` contained in `SHELL CAFE` does not count.

An alias makes a pair worth a hint, but the automatic criteria below that ask for
"similar merchants" need the direct similarity to be at least `merchant_threshold`
(0.6).

`similarity(a, b)` works on normalized tokens:

- 1 when the normalized texts are equal.
- Otherwise the largest of the token Jaccard index, the trigram Jaccard index (taken
  per token with two spaces before and one after, as PostgreSQL's `pg_trgm` does), and
  0.8 when every token of the name with fewer tokens is a token of the other, those
  tokens hold at least four letters, and at least one of them is not a generic word.
  `Starbucks` and `STARBUCKS COFFEE (1234)`, `Uber` and `UBER *TRIP`, `FairPrice` and
  `NTUC FAIRPRICE XTRA` match this way; `KFC` (three letters), abbreviations such as
  `AMZN Mktp`, and a generic word alone such as `Coffee` against `FAMOUS COFFEE HOUSE`
  do not, until the user's first merge teaches an alias. The generic words name a kind
  of business: `bakery`, `bar`, `bistro`, `cafe`, `café`, `canteen`, `coffee`, `court`,
  `deli`, `diner`, `drinks`, `food`, `foods`, `fuel`, `grocery`, `hotel`, `kitchen`,
  `lunch`, `market`, `mart`, `minimart`, `parking`, `petrol`, `pharmacy`, `pub`,
  `restaurant`, `shop`, `station`, `store`, `supermarket`, `taxi`, `tea`, `toll`,
  `transport`.
- At most 0.5 when both texts carry reference tokens (step 5 of normalization) and
  share none: `Hotel 1888` and `HOTEL 1929` are different hotels.

**Merchant normalization** is deterministic and locale-independent:

1. Lowercase (Unicode).
2. Strip one card-processor prefix followed by `*`: `sq`, `tst`, `sp`, `pp`, `paypal`,
   `iz`, `izettle`, `zettle`, `sumup` or `pos`. `SQ *BLUE BOTTLE` reads `blue bottle`.
3. Delete apostrophes (`'`, `’`): `McDonald's` reads `mcdonalds`.
4. Turn every other character that is not a letter or digit into a space, and split
   into tokens.
5. Drop reference tokens (four or more characters containing a digit, such as store
   numbers) and noise tokens: `the`, `pte`, `ltd`, `inc`, `llc`, `co`, `corp`, `plc`,
   `www`, `com`, `net`, `sg`, `sgp`, `singapore`, `us`, `usa`. If that drops every token,
   keep them all.
6. Join the tokens with single spaces.

**Automatic.** A candidate is automatic when it carries no `possible_duplicate_of` of
its own, the dates are at most 1 day apart, and:

- `keep` or `absorb`: the amounts are exact and the merchants match (through an alias,
  or direct similarity ≥ `merchant_threshold`, 0.6).
- `settle`: the merchant is known (a learned alias names the settled alert's
  `bank_merchant`), the two bank texts are directly similar (≥ 0.6), and either the
  amounts are exact or the hold is a draft. A confirmed hold's amount is final. A pair
  linked only through the alias table is a hint.
- `duplicate`: never. Copies of an alert are not merged into each other.

An automatic merge never confirms an entry: `keep` keeps its flag (see `merge`, step 2),
so a settled hold stays a draft until the user reviews it.

A non-automatic candidate is listed when its score is at least `hint_threshold` (0.6).
A `duplicate` candidate is listed only when it looks like another copy of the same
alert: the same date, similar bank descriptors (see above) and, when both record one,
the same `extractor_id` up to its version (`template:<issuer>`, without `:v<n>`, so
copies parsed before and after a template update still match). A repeat purchase on
the next day is not a copy.

**Outcome.**

- No candidate: `create`. The op is committed as submitted.
- Exactly one candidate, which is automatic, and `auto_merge` is on: `merge`. The op is
  committed as submitted, then `{"op": "merge", "keep", "absorb", "auto": true}` as a
  separate op. The core marks `keep` with `auto_merged: "true"`.
- Anything else: `create_with_hint`. The entry is committed as a draft (`!`) whose
  `possible_duplicate_of` lists up to 10 candidate ids, best score first, ties by id.
  A confirmed manual entry becomes a draft: the review the hint asks for is the user's
  confirmation. Two identical coffees on one day are two candidates, so they are only
  hinted. A second copy of an alert, such as a manual forward of an alert that was also
  auto-forwarded, is hinted with the first.

If the ledger rejects the merge (a balance assertion, for example), the entry is
committed with the hint instead, and `merge_rejected` says why.

In the Durable Object, the create and the merge are committed in one transaction, the
create first, so whichever of the two arrives second triggers the merge. The merge op
is authored by `system`. On a device push, the acknowledgment's `annotated_body` is the
create as stored: the submitted body, or the hinted draft. An automatic merge is
reported next to it as `auto_merge: {op_id, seq, body}`, and pull returns both ops in
`seq` order. Each automatic merge is listed in `GET /v1/activity` with the `unmerge`
that undoes it. Clients must push an activity item's `undo` body exactly as served
(key order aside): the Durable Object recognizes a stale undo by that body, and a
rebuilt one is an ordinary op without that protection.

## WASM functions

Inputs and outputs follow CONTRACTS C1. `ops` is the committed history in `seq` order.

`ledger.apply` `{ ops, op }` commits `op` and returns:

```json
{
  "body": {"op": "merge", "keep": "a", "absorb": "b", "auto": true},
  "directives": [{"id": "a", "type": "transaction", "date": "2026-01-05", "flag": "*", "payee": "Blue Bottle",
                  "narration": "Coffee", "meta": "{\"auto_merged\":\"true\",...}", "links": "[\"email-8f3a1c\"]",
                  "tags": null, "status": "active"}],
  "postings": [{"directive_id": "a", "idx": 0, "account": "Liabilities:Card", "units_num": "-4.50", "units_ccy": "SGD",
                "cost_num": null, "cost_ccy": null, "price_num": null, "price_ccy": null}],
  "status_changes": [{"id": "b", "status": "merged"}],
  "alias_changes": [{"pattern": "SQ *BLUE BOTTLE", "alias": {"payee": "Blue Bottle", "account": "Expenses:Coffee"}}]
}
```

- `body`: the canonical body to store in `ledger_ops.body`.
- `directives`: full rows for directives that the op created or changed
  (`create`, `amend`, `merge` and `unmerge` keep, `dismiss_duplicate`). Upsert them, and
  replace all posting rows of each with the `postings` that carry its `directive_id`.
  `void` returns no rows.
- `status_changes`: `void` gives `voided`, plus `active` for each entry absorbed by a
  merge it ended (see `void`). `merge` gives the absorbed entry `merged`, and `unmerge`
  gives it back `active`. Apply them as
  `UPDATE directives SET status = ? WHERE id = ?`. Rows keep their last content.
  Postings of non-active directives remain. Every aggregate over `postings`
  (balances, budget spend) must join `directives` and filter
  `directives.status = 'active'`.
- `alias_changes`: patterns whose effective learned alias changed. Upsert
  `merchant_aliases` when `alias` is an object and delete the pattern when it is `null`.
  When merges in effect learned the same pattern, the latest wins, so an unmerge can
  restore an earlier alias. A `void` that ends merges forgets their aliases the same way.

`ledger.apply` `{ ops, op, match }` runs the matcher (see "Matcher") on `op` and commits
the outcome. `match` is
`{"source": "email" | "device", "settings": {"auto_merge", "merchant_threshold", "hint_threshold"}, "merchant_aliases": [{"pattern", "payee", "account"}], "merge_op_id"}`.
Only `source` is required. Settings default to `true`, 0.6 and 0.6, and without
`merge_op_id` a merge outcome becomes a hint. The output is the applied op's output
(with `body` rewritten for a hint), plus:

```json
{
  "match": {"outcome": "merge", "keep": "manual-1", "absorb": "email-1",
            "candidates": [{"id": "email-1", "relation": "absorb", "score": 1.0, "exact_amount": true,
                            "days": 0, "merchant": 1.0, "via_alias": false, "auto": true}]},
  "merge": {"op_id": "merge-1", "body": {"op": "merge", "keep": "manual-1", "absorb": "email-1", "auto": true},
            "directives": ["..."], "postings": ["..."], "status_changes": ["..."], "alias_changes": ["..."]}
}
```

`match.outcome` is `create`, `merge` (with `keep` and `absorb`) or `create_with_hint`
(with `possible_duplicate_of`). `merge` is present only when the merge was committed:
store it as the next op, after the applied op.

`meta`, `links` and `tags` in directive rows are JSON strings, or `null` when empty.
`flag` is `"*"` or `"!"` for transactions, `"*"` for reversals and `null` otherwise.

`ledger.apply` rejects an op unless the resulting ledger passes the ledger rules and
exports exactly to Beancount, so a committed ledger can always be exported.

`ledger.check` `{ ops }` returns `{"ok": true}` if the history replays and builds a valid ledger.

`ledger.export` `{ ops }` returns `{"beancount": "..."}` for the active directives.

`ledger.state_summary` `{ ops }` returns derived state for rebuilding side tables:

```json
{
  "format": 2,
  "directives": {"active": 12, "voided": 1, "merged": 2},
  "aliases": [{"pattern": "SQ *BLUE BOTTLE", "payee": "Blue Bottle", "account": "Expenses:Coffee", "merge_op": "m1"}],
  "merges": [{"merge_op": "m1", "keep": "a", "absorb": "b", "auto": true, "undoable": true}]
}
```

`merges` lists merges in effect in commit order. `undoable` is false when `keep`
changed after the merge (see `unmerge`). Ledger rules can still reject an unmerge that is undoable by
this flag.

## Beancount export

Transactions export as
`DATE FLAG ["payee"] "narration" #tag... ^link...`, followed by one indented
`key: "value"` line per metadata key in key order, then the postings. Strings escape
`\` and `"`. Budgets export as native Fava budgets, with an
`operating_currency` option for each active budget currency:

```beancount
option "operating_currency" "SGD"

2026-01-01 custom "budget" Expenses:Coffee "monthly" 80.00 SGD
2026-01-05 ! "Blue Bottle" "Coffee" #coffee ^email-8f3a1c
  card_last4: "4242"
  source: "email"
  Liabilities:Card  -4.50 SGD
  Expenses:Coffee  4.50 SGD
```

Voided and merged directives are not exported.
