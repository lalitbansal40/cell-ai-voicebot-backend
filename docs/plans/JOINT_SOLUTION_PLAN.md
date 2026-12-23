# Pinnacle Joint Solution credit line (JS) — plan

Written 23 Dec 2026, updated after QA review (final rules). Source: Pinnacle "Joint
Solution APIs new" (owner's PDF).

## Goal

New WhatsApp numbers connected **Meta direct** (our Meta app, Embedded Signup with the
Joint Solution id) where **the platform pays Meta** get **Pinnacle's credit line** through
Pinnacle's console APIs. Every Graph API call (ours, or the customer's own) is billed on that
credit line; we bill the customer's wallet:

- per message, as today (hold → capture in `billing-hook.ts`), and
- every few hours we fetch Meta's bill (`pricing_analytics`) and charge the wallet for paid
  messages Meta billed beyond the ones we sent (sends outside our platform), crediting back
  when Meta lowers a day's bill.

The superadmin turns the feature on/off, stores Pinnacle's console API key, and can share,
disable (suspend) and enable the credit line per number.

**Numbers already onboarded keep working exactly as today.** Migration 0034 stamps every
existing non-Pinnacle row `creditLine.via: 'platform_meta'` (platform- or customer-paid,
attached or not), so none of them can ever take the joint path, even after a later payer
switch; managed (Pinnacle relay) numbers are untouched. JS applies only to a Meta-direct,
platform-payer row created after the migration (`via` null) whose billing step runs while JS
is enabled and whose credit line is not attached.

## Pinnacle's steps (from the PDF) → where they live

| PDF step          | Call                                                                                                                                                      | Ours                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1 Embedded Signup | frontend `embedded-signup.ts` with `solutionId` (exists)                                                                                                  | unchanged; superadmin sets the JS solution id (exists: `PUT /admin/whatsapp/solution-id`) |
| 2 Relay           | `POST https://consolev1.pinbot.ai/api/client-embedded-detail-receiver` header `apikey`, body `{ waba_id, phone_numberid, business_id }`                   | billing step, first run. `business_id` = WABA `owner_business_info.id`                    |
| 3 Credit line     | `POST https://consolev1.pinbot.ai/api/join-solutions-share-creditline-api` body `{ business_id, waba_currency, waba_id }` — **wait 3–4 min after step 2** | job `whatsapp.joint_share`, ≥ `shareDelayMinutes` (default 4) after the relay             |
| 4 Subscribe       | `POST /{waba}/subscribed_apps` (our token)                                                                                                                | existing `subscribe` step                                                                 |
| 5 Register        | `POST /{phone}/register`                                                                                                                                  | existing registration step (runs after billing)                                           |
| 6 2-step PIN      | `POST /{phone}` `{pin}`                                                                                                                                   | existing (register sets the PIN)                                                          |

Pinnacle's console answers: treat HTTP 2xx with a body `status` of `failed|failure|error`
(any case) or `success:false` as a failure; keep its `message` words (scrubbed, ≤300 chars).
"Authentication failed" / 401 / 403 → key invalid. Never log the key.

## Data

### Platform setting `whatsappJointSolution` (`PlatformSettingsModel`, no env variable)

```ts
{
  enabled: boolean;                 // default false
  consoleApiKeySealed: string|null; // sealSecret(); API returns keyLast4 only
  currency: 'INR'|'USD'|...;        // CREDIT_LINE_CURRENCIES, default 'INR'
  shareDelayMinutes: number;        // 3..30, default 4
  usageEveryHours: number;          // 1..24, default 6
}
```

Console base URL: constant `https://consolev1.pinbot.ai` (fake client in tests, same pattern
as `fake-pinnacle.ts`).

### Channel `creditLine` additions (migration `0034-joint-credit-line.ts`)

```ts
creditLine: {
  ...existing,
  via: 'platform_meta' | 'pinnacle_joint' | null;   // existing non-Pinnacle rows: platform_meta; new rows: null
  relayedAt: Date|null;
  sharedAt: Date|null;
  suspendedAt: Date|null;
  suspendedBy: ObjectId|null;
  suspendReason: string|null;        // ≤200
  attempts: number;                  // share attempts
}
```

`CREDIT_LINE_STATUSES` gains `'pending_share'` and `'suspended'`.

### Collection `whatsappJointUsage` (one row per account × WABA × UTC day × category)

`{ accountId, wabaId, day: 'YYYY-MM-DD', category, metaVolume, metaCostMicros, ourVolume,
outsideVolume, capturedMicros, targetMicros, recoveredMicros, seq, lastFetchedAt }`, unique on
`(accountId, wabaId, day, category)`. The money truth is the ledger (entries with ref `usage` /
`wa-joint:{waba}:{day}:{category}`); `recoveredMicros` mirrors their net and `seq` counts them.

Messages gain `sentAt` (when Meta accepted our send; set by `send.job.ts`).

## Behaviour

### Billing step (`billing-setup.ts`)

Order inside `setupBilling` (`provider !== 'pinnacle'`):

1. `creditLine.via === 'pinnacle_joint'` → **joint path**, before the payer check: a joint
   row stays joint and platform-paid (Retry setup never re-reads the account payer for it)
   and never becomes `not_needed`.
2. `metaPayer === 'customer'` → `not_needed` (keeps `via`).
3. `creditLine.status === 'attached'` → unchanged (skip).
4. `via` null (created after the migration), JS enabled and key set → **joint path**:
   - not relayed → relay (step 2); success → `{ via:'pinnacle_joint', status:'pending_share',
relayedAt: now, error:null }` and `fail = { code:'credit_line_pending', message:'The credit
line is being set up. This takes about 5 minutes.', step:'billing' }` (channel shows
     `action_needed`; owner text "Billing for this number is being activated…").
   - relayed, `status === 'pending_share'` → same pending fail (the job shares it).
   - `status === 'suspended'` → `fail = { code:'credit_line_suspended', message:'WhatsApp
billing for this number is paused by support.', step:'billing' }`.
   - relay error (or no key / no business id) → `status:'failed'`, `fail = { code:
'credit_line_failed' | 'credit_line_not_configured', message: "WhatsApp billing for this
number couldn't be activated. Support has been told." }` — owners never see Pinnacle's name
     or words (those stay in `creditLine.error`, superadmin only); support gets a platform bell.
   - relayed and `status === 'failed'` (every share attempt failed) → the same failed reason;
     Retry setup / the health pass never restart it — only superadmin **Share now** does.
5. else → existing BSP path (`META_CREDIT_LINE_ID`); success stamps `via: 'platform_meta'`.

Admin confirm (`confirmCreditLine`) on a joint row → 409 ("use Share now instead").

### Job `whatsapp.joint_share` (repeat every 2 min, worker of the WhatsApp/billing queue)

For channels `creditLine.via:'pinnacle_joint', status:'pending_share', relayedAt ≤ now − delay`
(limit 50, oldest first): call share (step 3). One sweep at a time and one share per number
at a time (sweep and Share now): Redis locks with a random token, released only by their
holder (Lua compare-and-delete); sweep lock 30 min with a 20 min work budget, number lock
10 min. Success → `status:'attached', sharedAt, at,
error:null`, audit `whatsapp.credit_line_attached` `{ via:'pinnacle_joint' }`, then **resume
setup** from the billing step (same function as Retry setup; it continues to registration and
connects the number). Failure → `attempts+1`, `error`; after 5 attempts → `status:'failed'`,
platform notification. Key invalid → stop, notify platform once. A pause that races the share
wins, but `sharedAt` is recorded (the share happened at Pinnacle), so Resume goes straight to
`attached` and usage billing covers it.

### Sending gate

Every outbound send path (inbox reply, templates, campaigns, flows, public API, calling if it
bills) refuses a channel with `creditLine.via === 'pinnacle_joint'` and `status !== 'attached'`
with `AppError('WA_CREDIT_LINE_INACTIVE')` (409, "WhatsApp billing for this number is not
active."). Find the single shared send guard (channel status check) and add it there.

### Superadmin disable / enable (per channel)

- **Disable** `{ reason }`: `status:'suspended', suspendedAt/By/Reason`; sends refused by the
  gate. Audit `whatsapp.credit_line_suspended`. Pinnacle has no revoke API in the PDF, so the
  line stays at Meta; usage outside our platform is still charged by the usage job. The UI
  says so ("Ask Pinnacle to remove the credit line if the customer must not send at all").
- **Enable**: if `sharedAt` set → `status:'attached'`, clear suspension; else →
  `pending_share` (job shares). Audit `whatsapp.credit_line_resumed`.
- **Share now**: run relay (if not relayed) + share immediately (ignores the delay), resume
  setup on success. Audit `whatsapp.credit_line_attached`.

### Bill fetch → wallet (`billing.whatsapp_joint_usage`, every `usageEveryHours`, default 6 h)

Gate: atomic `SET wa:joint-usage:gate NX PX (usageEveryHours − 5 min)`; run lock
`wa:joint-usage:lock` (token, 60 min, 40 min work budget).

For each WABA with a `pinnacle_joint` channel whose line was relayed (`relayedAt` set,
status attached / suspended / failed; managed numbers skipped):

1. Billable days: closed UTC days only (≤ yesterday), from the first UTC midnight after
   `sharedAt` (the share day was paid elsewhere), the last 4 closed days (a late charge after
   the 72 h hold reaper still lands inside); one more day before them is used for netting
   only. Never shared → nothing billable (platform alert if Meta bills paid volume anyway).
2. `meta.getPricingAnalytics` with the `PHONE` dimension; only `REGULAR` points (free
   customer-service / entry-point points carry no cost or volume). Costs parsed with
   `Math.round(Number(cost) × 1e6)`; a non-finite cost → skipped + alert. Non-INR WABA →
   skipped + alert (no charge).
3. Each point goes to the account whose number it is, using only rows that held the number
   on that day (`connectedAt ≤ end of day`, not disconnected / deleted before it), so a number
   that moved to another account never takes (or refunds) the earlier account's days. A
   number nobody held — or two accounts held — goes to the only joint account on the WABA,
   if there is exactly one; otherwise that day is left as it is for everyone (no charge, no
   correction) and support is alerted.
4. Our volume per day × category: our outgoing messages of the account's numbers on the WABA
   by send time (`sentAt`, else `at`), billing held / captured / late-charged (held counts as
   covered; free pricing types excluded).
5. Outside volume, by volume not cost (rate drift and Meta re-categorising one of our messages
   are never "outside"): over the whole window per category, Meta − ours (the total excess
   split over categories with a positive excess, whole messages), then put on the days where
   Meta's count beat ours, in proportion — our surplus one day cancels Meta's excess the next.
6. Target per (account, WABA, day, category) = outside volume × Meta's per-message cost of that
   category and day × (1 + markup), or × the account's fixed price.
7. `recovered` = net of the row's ledger entries (by ref). `delta = target − recovered`:
   `> 0` → a `whatsapp_charge` debit (allowNegative); `< 0` → a `refund` credit "WhatsApp Meta
   bill correction ({day})", never more than recovered. Key
   `wa-joint-usage:{accountId}:{wabaId}:{day}:{category}:{seq}`; the usage row is written in
   the same transaction, conditional on the `seq` read. Breakdown `metaCostMicros` /
   `markupMicros` keep the row's ledger at the target's split (a correction gives back the
   Meta cost it charged). Charge note "WhatsApp messages sent outside NotifyNow (Meta bill,
   {day})"; after a real charge the account bell: "Meta billed WhatsApp messages that weren't
   sent through NotifyNow ({days})".
8. Spend reports net the corrections: wallet usage chart, reseller spend, analytics spend and
   the WhatsApp margin report (whose billed amount includes the usage job's net).

Superadmin report: `GET /admin/whatsapp/joint-usage?accountId&from&to` rows above +
totals. The nightly reconcile keeps running (it now counts only REGULAR points).

## API (backend → frontend contract)

All under `/api/v1/admin` (requirePlatformAdmin, `blockWhenImpersonating()` on writes):

| Method | Path                                               | Body                                                                                                                         | Answer `data`                                                                                                                                                                                                               |
| ------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/whatsapp/joint-solution`                         | —                                                                                                                            | `{ enabled, keyLast4                                                                                                                                                                                                        | null, solutionId | null, currency, shareDelayMinutes, usageEveryHours }` |
| PUT    | `/whatsapp/joint-solution`                         | `{ enabled?, apiKey?, currency?, shareDelayMinutes?, usageEveryHours? }` (apiKey: trimmed, no spaces, 8..512; `null` clears) | same as GET                                                                                                                                                                                                                 |
| POST   | `/whatsapp/channels/:id/joint-credit-line/share`   | —                                                                                                                            | channel admin row                                                                                                                                                                                                           |
| POST   | `/whatsapp/channels/:id/joint-credit-line/disable` | `{ reason }` (3..200)                                                                                                        | channel admin row                                                                                                                                                                                                           |
| POST   | `/whatsapp/channels/:id/joint-credit-line/enable`  | —                                                                                                                            | channel admin row                                                                                                                                                                                                           |
| GET    | `/whatsapp/joint-usage`                            | query `accountId?`, `from?`, `to?` (YYYY-MM-DD, ≤ 92 days)                                                                   | `{ rows:[{accountId, accountName, wabaId, day, category, metaVolume, ourVolume, outsideVolume, metaCostMicros, capturedMicros, targetMicros, recoveredMicros}], totals:{metaCostMicros, capturedMicros, recoveredMicros} }` |

The admin channel row (`accountWhatsApp` list) adds:
`creditLineVia: 'platform_meta'|'pinnacle_joint'|null, creditLineRelayedAt, creditLineSharedAt,
creditLineSuspendedAt, creditLineSuspendReason, creditLineError` (ISO strings / null).
Owner channel JSON: `creditLine: { status }` keeps its shape; reason codes `credit_line_pending`
and `credit_line_suspended` get owner texts in `MANAGED_REASON_TEXT`-style map for Meta numbers.

New error codes: `WA_CREDIT_LINE_INACTIVE` (409), `JOINT_SOLUTION_NOT_CONFIGURED` (409),
`JOINT_SOLUTION_KEY_INVALID` (422), `JOINT_SOLUTION_PARTNER_ERROR` (502, details = partner words).

Audit actions: `whatsapp.joint_solution_updated` (never the key), `whatsapp.credit_line_suspended`,
`whatsapp.credit_line_resumed` (+ existing `whatsapp.credit_line_attached`). Update the audit
catalogue tests/docs and the API docs (`docs/conventions/api.md`, `audit.md`), OpenAPI
(`npm run openapi` / check), CHANGELOG.

## Frontend

1. **Superadmin → WhatsApp page** (`AdminWhatsAppPage.tsx`): card "Pinnacle Joint Solution
   credit line": enable switch, console API key field (password with Show, "Stored encrypted;
   never shown again", shows `•••• last4`), currency select, share delay, bill fetch interval,
   Save. Note under it: "Applies to new Meta-direct numbers where the platform pays Meta.
   Numbers already connected are not changed." Shows the solution id set above it.
2. **Superadmin → account → WhatsApp card** (`WhatsAppCard.tsx`): for `creditLineVia ===
'pinnacle_joint'` rows a chip "Joint credit line: Waiting to share / Active / Paused /
   Failed" with relayed/shared times and error words; actions **Share now**, **Pause billing**
   (dialog with reason + the Pinnacle note), **Resume billing**.
3. **Superadmin → WhatsApp billing**: "Outside-platform usage (Joint Solution)" table from
   `/whatsapp/joint-usage` with account filter and date range; money with `formatInr`.
4. **Owner number card**: reason texts — `credit_line_pending`: "Billing for this number is
   being activated. We'll let you know when it's ready."; `credit_line_suspended`: "WhatsApp
   billing for this number is paused. Contact support." Send errors `WA_CREDIT_LINE_INACTIVE`
   shown with that text.
5. Regenerate `schema.gen.ts` from the backend OpenAPI; tests for each piece.

## Tests (each suite once, `--maxWorkers=4`)

Backend: fake console client (valid / invalid key / failure body); billing step joint path
(relay → pending, suspended, failed, BSP path untouched when JS off, existing attached rows
untouched); share job (delay respected, success resumes setup → connected, retries → failed);
send gate; disable/enable/share routes (403 for non-superadmin, impersonation blocked);
usage job (closed days from the day after the share, PHONE attribution per day, free points
ignored, held-then-captured and send-time day boundaries, window netting, reversal credits,
crash safety, fixed-price accounts, alerts, token locks, spend reports netted); settings
route never returns the key; migration stamping.
Frontend: settings card, row actions, usage table, owner texts.

## Out of scope / owner follow-ups

- Revoke at Meta: needs a Pinnacle revoke API (ask Pinnacle). Until then "Pause" blocks our
  platform only and outside usage is charged to the wallet.
- Moving existing numbers to the joint credit line: not done (owner: existing numbers stay).
