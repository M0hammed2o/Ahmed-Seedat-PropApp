# Property-level access model: decided and pending (2026-11-23)

The rule since migration 220 is simple:

- An organisation member with **selected** property access sees and changes only the data of the
  properties they were given.
- An **all-properties** member is automatically administrator on every property.

This page records the tables where that rule now holds, and the remaining ones that need a product
decision.

## Decided and implemented (local branch, not deployed)

| Table                                             | Migration | Rule                                                                                                                     | Before                                                                                                                                     |
| ------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Money tables (invoices, rent schedules, budgets…) | 220       | Lease or property access                                                                                                 | Org-wide                                                                                                                                   |
| `utility_responsibility_settings`                 | 225       | Property access to read; finance write plus accountant to change                                                         | **Real leak**: a selected-property accountant could read and change another property's settings                                            |
| `property_expected_categories`                    | 225       | Explicit property access                                                                                                 | Already isolated indirectly (its policy queried RLS-scoped `properties`)                                                                   |
| `announcements` (property-specific)               | 227       | Read: notices for accessible properties plus org-wide notices. Write: operations write on the property                   | **Leak**: notices for other properties were readable and postable                                                                          |
| `tenant_invitations`                              | 227       | Same rule as `tenants`: no lease yet means all staff; otherwise property access (`property_manager` to create or change) | **Leak**: destination hint and expiry of other properties' invitations were readable. Writes were already refused by the org-match trigger |
| `available_staff_seats` / `available_owner_slots` | 227       | No anonymous EXECUTE                                                                                                     | Anonymous users could read a seat count for any organisation id                                                                            |
| Municipal reconciliation (223–226)                | 223       | Utility read/write sets; disputes writer-only; full account number never client-readable                                 | New                                                                                                                                        |

## Pending a decision

The current behaviour is unchanged until you approve one of these.

### 1. `bank_transactions` (org-wide for viewer and accountant roles)

- **What it is:** bank-feed lines on the organisation's bank accounts, often trust accounts holding
  several properties' money. `property_id` is optional: a line is tagged to a property only once
  matched.
- **Recommendation:**
  - Selected-property accountants see lines tagged to their properties.
  - Untagged lines stay visible only to all-properties members and principals, because they may
    belong to anyone.
  - Reconciling (matching) a line should need finance write on the property it is matched to.
- **Why not done:** it changes who can reconcile the bank feed. An organisation that relies on one
  selected-property bookkeeper to match everything would lose that ability.

### 2. `whatsapp_messages` (manager-wide within the organisation)

- **What it is:** the delivery log of every WhatsApp message (tenant reminders, staff
  notifications). It links to its subject polymorphically (`related_entity_type` / `id`) and to
  people by number or `to_user_id`.
- **Current exposure:** managers of the same organisation only; never across organisations. Tenant
  conversation content lives in `tenant_conversation_messages`, which **is** property-scoped (219).
- **Recommendation:**
  - Add a nullable `property_id`, filled when the message is queued from a lease, tenant or
    property subject.
  - Restrict selected-property managers to rows for their properties plus org-level rows.
- **Why not done:** it needs a backfill of historical rows by resolving polymorphic links, and a
  decision on who sees org-level messages.

### 3. Org-wide announcements posted by selected-property staff

- A selected-property agent can still post a notice with no property, which reaches every
  property's tenants.
- **Recommendation:** org-wide posting requires all-properties access or a manager role.
- **Why not done:** it removes a capability some agents may use today.

### 4. Your own tenancy or ownership in another organisation, shown on staff screens (new, 2026-11-24)

- **What happens today (and before any change on this branch):** RLS lets a person see their own tenancy
  rows (as a tenant) and their own properties (as an owner) in any organisation. A staff member of
  organisation A who also rents, or owns property, in organisation B therefore sees those organisation-B
  rows on A's staff list pages (leases, units, properties, consolidated totals).
- **What this branch does:** keeps that behaviour exactly. `visibleOrgIds()` includes those
  organisations, so the TD-96 performance filter never changes a result. No local user has this mix, so
  no test data exercises it beyond the unit test.
- **Recommendation:** staff screens show only organisations the person works for; their own tenancy and
  ownership stay in the tenant and owner portals. That is a one-line change in `visibleOrgIds()` plus a
  test, but it changes what some people see, so it is your decision.

### 5. Default conversation retention period

- Organisations can set 30–3650 days; the default is none (keep). Whether Proplyst should recommend a
  default, and what, is a legal question. No period is assumed anywhere in the code.

## Conversation privacy (TD-92, migrations 228 and 231)

**Account deletion** now also redacts the content of the person's tenant WhatsApp conversations:

- message text and media references;
- the assistant's context;
- the conversation number;
- matching WhatsApp log bodies, payloads and numbers;
- messages addressed to them.

**Kept:**

- that messages existed, with their direction, intent and time;
- STOP/START consent records, with their free text redacted, as proof an opt-out was honoured;
- all financial, maintenance, approval and audit records.

**Optional retention:** organisations can set a period of 30–3650 days. It is empty by default,
meaning content is kept. When set, the daily job redacts older content the same way. **No legal
retention period is assumed.** You or your legal adviser should decide whether to recommend a
default.

**Not changed:** the `tenants` row (the lease party's name and contact details) is the landlord's
lease record and survives a portal account deletion.

**Audit of 227 and 228 (2026-11-24):**

- **Defect fixed (231):** WhatsApp log rows were matched on phone number alone. One organisation's
  retention period, or an account deletion linked to one organisation, also redacted ANOTHER
  organisation's log rows for the same number (someone renting from two landlords, a shared or recycled
  number). They are now matched on (organisation, number) taken from the person's own conversations;
  a person linked in several organisations is still redacted in each. Red/green test:
  `conversation_privacy_scope_231`.
- **Checked, no defect:** every policy on `announcements` and `tenant_invitations` is the one 227
  defines (no older permissive policy left that would cancel it); RLS is on for all six conversation
  and notice tables; the redaction functions are callable by the service role only; consent events have
  no UPDATE policy, so the evidence-redaction allowance in their trigger cannot be reached by a client;
  `tenant_conversations` has no unique constraint on the number, so repeated deletions in one
  organisation cannot fail on the placeholder number.
- **Records kept on deletion (proved):** `account_deletion_records_231` gives the deleted tenant a
  lease, an invoice, a payment, an audit event, a maintenance ticket, a 500-day-old WhatsApp log row
  and a STOP record, then fingerprints EVERY other table in `public` around the deletion step: none
  changes. A deliberate change to one invoice inside the step makes the test fail and name the table.

## Cross-organisation and cross-property checks run

- **pgTAP, on the local stack:**
  - organisation isolation and the selected-property rules for municipal data (223, 224);
  - the money tables (220);
  - utility settings (225);
  - announcements and invitations (227);
  - conversation tables (219, 221);
  - redaction scope (228: another tenant's conversation untouched; 231: another organisation's
    records for the same number untouched);
  - membership policies (232: active, revoked, invited, suspended and archived memberships and
    outsiders; equivalence checked for all 381 local users).
- **Multi-organisation scope (vitest, real local database):** for a member of two organisations plus a
  revoked membership and a foreign organisation, the explicit organisation filters return exactly
  what RLS alone returns, and naming other organisations never widens the result.
- **API integration tests:** the manager copilot's municipal answers stay within the asking user's
  access; tenants get no municipal data.
- **By reading the code:** no assistant path calls approval, dispute-transition or credit
  functions. The only assistant write to municipal data is a dispute **draft**, under the user's own
  session.
