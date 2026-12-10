# Email templates

The bundled `example-bank.toml` and its fixture messages are synthetic. Each real issuer
below needs redacted, real notification samples before its template can be enabled.
Confirm the exact From domains for each alert channel against the samples and check
that the original mail has an aligned DKIM pass. Website domains are insufficient
evidence of the notification sender.

| Issuer | Sender domains to confirm from samples | Fixtures needed |
| --- | --- | --- |
| DBS/POSB | DBS and POSB card and bank alert From domains | `dbs-posb/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| OCBC | OCBC card and bank alert From domains | `ocbc/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| UOB | UOB card and bank alert From domains | `uob/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| Citi SG | Citibank Singapore alert From domains | `citi-sg/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| AMEX SG | American Express Singapore card alert From domains | `amex-sg/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml` |
| HSBC SG | HSBC Singapore card and bank alert From domains | `hsbc-sg/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| Chase | Chase US card and bank alert From domains | `chase/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |
| Amex US | American Express US card alert From domains | `amex-us/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml` |
| Capital One | Capital One US card and bank alert From domains | `capital-one/purchase.eml`, `refund-or-reversal.eml`, `fx-or-hold.eml`, `transfer.eml` if sent |

For refund, reversal, FX or hold variants that the issuer doesn't send, use additional
real variants to reach three fixtures and document the issuer's actual coverage.
Keep the MIME structure and the text around captured values. Replace personal details,
account identifiers, merchants, amounts, tracking tokens and live links with test
values while preserving their format. Pair every `.eml` with a `.expected.json`.

## Add a template

1. Add `<issuer>.toml` here and `fixtures/<issuer>/*.eml` with matching expected JSON.
   The build script embeds every TOML file. The golden test discovers the pairs
   and runs PostalMime and the compiled WASM facade.
2. Use a stable `bank` identifier, exact lowercase `sender_domains` and a
   `subject_regex` specific to the alert. Increment `version` when changing the template.
3. Write `[[patterns]]` in match order. Capture `amount`, `currency`, `merchant`,
   `date`, `card_last4` and `kind` by name. A pattern may make the last-four
   capture optional for alerts without a card suffix. Use the booked currency and
   amount for FX. Supported kinds are `purchase`, `refund`, `transfer`, `auth_hold`
   and `reversal`. By default a purchase, hold or transfer debits the source
   and a refund or reversal credits it. Use a pattern's `direction = "inflow"`
   or `"outflow"` when an alert represents the opposite direction.
4. Set `date_formats` in Chrono strftime syntax and configure the amount's
   decimal and optional grouping separators. An expected file contains optional
   mapping `lookups` and the complete `result` of `email.parse`.

Run `npx turbo run test --filter=peanut-count-edge` from the worktree root.
