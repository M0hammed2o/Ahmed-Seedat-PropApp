# Cemetery pricing catalogue (slice 1, migration 191)

**Status:** built and tested on the local branch `feature/cemetery-pricing-catalogue` (from `phase0/security-reliability`).
It is not pushed, not merged and not deployed. It is a database-only slice: there is no API or screen yet (slice 2).

## What it does

Each organisation keeps its own prices per cemetery. Nothing about any client is in the code.

| Concept       | Table                                         | Notes                                                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VAT treatment | `cemetery_pricing_settings`                   | One row per organisation: `vat_registered`, `vat_rate`, `prices_include_vat`. **No row means not VAT registered**, so VAT is never added unless someone configures it                                                                                                                                          |
| Price book    | `cemetery_price_books`                        | A dated version for one cemetery: `draft` → `active` → `retired`. Active and retired books of one cemetery cannot overlap in dates; VAT treatment is frozen onto the book at activation                                                                                                                        |
| Price item    | `cemetery_price_items`                        | A unique code per book. Category: `grave`, `opening`, `preparation`, `burial_service`, `maintenance`, `product`, `administration` or `other`. Basis: `fixed` (amount) or `percent` (percentage of named fixed items). Discount flag. VAT treatment `standard`, `zero_rated` or `exempt`. Optional `unit_label` |
| Package       | `cemetery_packages`, `cemetery_package_items` | Bundles items from the same book, with quantities. Optional lines are offered and priced only when chosen                                                                                                                                                                                                      |

### Lifecycle rules (enforced in the database, not the UI)

- A book is created as a **draft**. A draft's items, packages and package lines can be added, changed and deleted.
- **Activation** (`cemetery_activate_price_book`, or a direct `UPDATE … status = 'active'`, which gets the same checks)
  refuses:
  - a book starting before today (`cemetery_price_book_backdated`), so past prices can never be rewritten;
  - an empty book or an empty package;
  - a percentage that refers to a missing item or to another percentage (no chains or cycles);
  - a percentage (fee or discount) calculated only from discounts;
  - a package whose percentage line has a quantity other than 1, or none of its base items in the package;
  - any package that cannot be quoted on its own, without and with all its options. Activation actually runs the
    quote for each package, so every quote rule also applies at activation;
  - dates overlapping another active **or retired** book of the same cemetery (`cemetery_price_book_overlap`).

  On success it records who activated the book and when, and **freezes the organisation's VAT treatment onto the
  book**.

- An **active** book is frozen: its items, packages, package lines and VAT copy cannot change, and package lines cannot
  be moved to another package. The only allowed changes are:
  - moving its end date (`valid_to`) **earlier**, never into the past and never later;
  - retiring it once it has started, which ends it today. It keeps the dates it covered;
  - returning it to draft, **only if it has not started yet** (it never priced anything).
- **Retired** is terminal. Retired books still answer `cemetery_active_price_book` for the dates they covered.
- A **price increase** is a copy (`cemetery_copy_price_book`) edited as a draft. The current book is closed, and the new
  one is activated from the next day.
- Books are never deleted. Every change to settings, books, items, packages and package lines is written to
  `audit_events`.

### Quote rules (`cemetery_price_quote(book_id, selection)`)

Selection: `{"items":[{"code":"OPENING","quantity":1}], "packages":[{"code":"STANDARD","optional":["TENT"]}]}`.

- **Fixed line** = amount × quantity.
- **Percentage line** = percent × (sum of the selected fixed lines named in `percent_of`) ÷ 100. Discounts named there
  count with their sign. The quantity must be 1. If none of the base items is selected, the quote is **refused**; it
  never silently charges zero.
- **Discount lines** are negative. A fee below zero (`cemetery_negative_fee`) and a discount above zero (`cemetery_positive_discount`) are
  refused, and so is a
  quote whose total would be below zero.
- **Rounding:** money is rounded to cents per line, half away from zero.
- **VAT per line:** drafts use the organisation's current settings; active and retired books use their frozen copy.
  VAT applies only when registered and the line is `standard`:
  - inclusive prices: VAT = gross × rate ÷ (100 + rate);
  - exclusive prices: VAT = net × rate ÷ 100.
- **The same item twice** (directly and through a package) is refused, which prevents double charging.
- **The quote only computes;** it records nothing. It returns the book's status, so later slices must require
  `active` before they bill. Invoices (slice 6) must **snapshot** the quote lines they bill.
- `cemetery_active_price_book(cemetery_id, date)` returns the book in force on a date.

### Access

The access model is the same as migration 184:

- reads need accountant+ in an organisation with `cemetery_enabled`;
- writes need manager+;
- other organisations, agents, viewers, module-off organisations and anonymous callers get nothing.

Every child row is tied to its organisation by composite foreign keys.

## Worked example (from the tests)

**Selection:** single grave R9,500 + opening R2,300 + preparation R450 + service fee 10% of (opening + preparation) +
pensioner discount 5% of the grave:

| Case                        | Net       | VAT                            | Gross     |
| --------------------------- | --------- | ------------------------------ | --------- |
| Not VAT registered          | 12,050.00 | 0.00                           | 12,050.00 |
| VAT 15%, prices include VAT | 10,478.26 | 1,571.74 (sum of per-line VAT) | 12,050.00 |
| VAT 15%, prices exclude VAT | 12,050.00 | 1,807.50                       | 13,857.50 |

## Rollback

Run `supabase/rollback/20260101000191_down.sql` with psql. It opens its own transaction and stops at the first
error. It **refuses** while any active or retired book
exists, because those books may have been quoted to customers. Drafts are dropped.

## Not in this slice

- the API and staff screens (slice 2);
- invoices and statements (slice 6);
- maintenance billing (slice 7);
- restricting a price to a grave site type (removed until a quote can take the site as input);
- promotions with date windows or usage limits, beyond discount items.
