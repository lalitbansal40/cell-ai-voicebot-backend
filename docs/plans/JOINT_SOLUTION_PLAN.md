# Pinnacle Joint Solution credit line (JS) — plan

Written 23 Dec 2026. Source: Pinnacle "Joint Solution APIs new" (owner's PDF).

## Goal

New WhatsApp numbers connected **Meta direct** (our Meta app, Embedded Signup with the
Joint Solution id) where **the platform pays Meta** get **Pinnacle's credit line** through
Pinnacle's console APIs. Every Graph API call (ours, or the customer's own) is billed on that
credit line; we bill the customer's wallet:

- per message, as today (hold → capture in `billing-hook.ts`), and
- every few hours we fetch Meta's bill (`pricing_analytics`) and charge the wallet for
  anything Meta billed that our per-message charges did not cover (sends outside our platform).

The superadmin turns the feature on/off, stores Pinnacle's console API key, and can share,
disable (suspend) and enable the credit line per number.

**Numbers already onboarded keep working exactly as today.** Managed (Pinnacle relay) numbers,
Meta-direct numbers with `creditLine.status` `attached` / admin-confirmed, and customer-pays
numbers are not touched. JS applies only to a Meta-direct, platform-payer channel whose
billing step runs while JS is enabled and whose credit line is not already attached.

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

### Channel `creditLine` additions (migration `0034-joint-credit-line.ts`, defaults only)

```ts
creditLine: {
  ...existing,
  via: 'platform_meta' | 'pinnacle_joint' | null;   // null for every existing row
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

`{ accountId, wabaId, day: 'YYYY-MM-DD', category, metaVolume, metaCostMicros,
capturedMicros, recoveredMicros, chargedPriceMicros, lastFetchedAt }`, unique on
`(accountId, wabaId, day, category)`.

## Behaviour

### Billing step (`billing-setup.ts`)

Order inside `setupBilling` for `provider !== 'pinnacle'`, `metaPayer === 'platform'`:

1. `creditLine.status === 'attached'` → unchanged (skip).
2. JS enabled and key set → **joint path**:
   - not relayed → relay (step 2); success → `{ via:'pinnacle_joint', status:'pending_share',
relayedAt: now, error:null }` and `fail = { code:'credit_line_pending', message:'The credit
line is being set up. This takes about 5 minutes.', step:'billing' }` (channel shows
     `action_needed`; owner text "Billing for this number is being activated…").
   - relayed, `status === 'pending_share'` → same pending fail (the job shares it).
   - `status === 'suspended'` → `fail = { code:'credit_line_suspended', message:'WhatsApp
billing for this number is paused by support.', step:'billing' }`.
   - relay error → `status:'failed'`, `fail = { code:'credit_line_failed', … partner words }`.
3. else → existing BSP path (`META_CREDIT_LINE_ID`) unchanged.

### Job `whatsapp.joint_share` (repeat every 2 min, worker of the WhatsApp/billing queue)

For channels `creditLine.via:'pinnacle_joint', status:'pending_share', relayedAt ≤ now − delay`
(limit 50, oldest first): call share (step 3). Success → `status:'attached', sharedAt, at,
error:null`, audit `whatsapp.credit_line_attached` `{ via:'pinnacle_joint' }`, then **resume
setup** from the billing step (same function as Retry setup; it continues to registration and
connects the number). Failure → `attempts+1`, `error`; after 5 attempts → `status:'failed'`,
platform notification. Key invalid → stop, notify platform once.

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

For each distinct `(accountId, wabaId)` with a `pinnacle_joint` channel ever attached:

1. `meta.getPricingAnalytics(token, waba, start = today−2 UTC, end = now)` (same call as
   `reconcile.ts`).
2. Per day × category: `metaCostMicros` from Meta; `capturedMicros` = sum of our
   `billing.metaCostMicros` for captured / late-charged messages of that WABA's channels that
   day/category (same query as reconcile).
3. `uncoveredMeta = max(0, metaCost − captured)`; `price = uncoveredMeta × (1 + markup of the
account's WhatsApp pricing)` (use `pricing.service.ts`; fixed-price accounts: use the
   per-message fixed price × uncovered volume).
4. `delta = price − recoveredMicros` (row so far). `delta > 0` → wallet charge with
   `allowNegative`, idempotency key `wa-joint-usage:{accountId}:{wabaId}:{day}:{category}:{newRecoveredMicros}`,
   ledger breakdown `kind:'whatsapp', waCategory, metaCostMicros, markupMicros`, description
   "WhatsApp messages sent outside NotifyNow (Meta bill, {day})". Update the row.
   Balance below zero after the charge → bell `wallet.whatsapp_late_charge`-style notice.
   Never refund (negative deltas are logged only).
5. Pinnacle numbers and non-JS channels are skipped. Errors per WABA are counted, not thrown.

Superadmin report: `GET /admin/whatsapp/joint-usage?accountId&from&to` rows above +
totals. The existing nightly reconcile keeps running unchanged.

## API (backend → frontend contract)

All under `/api/v1/admin` (requirePlatformAdmin, `blockWhenImpersonating()` on writes):

| Method | Path                                               | Body                                                                                                                         | Answer `data`                                                                                                                                                                       |
| ------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/whatsapp/joint-solution`                         | —                                                                                                                            | `{ enabled, keyLast4                                                                                                                                                                | null, solutionId | null, currency, shareDelayMinutes, usageEveryHours }` |
| PUT    | `/whatsapp/joint-solution`                         | `{ enabled?, apiKey?, currency?, shareDelayMinutes?, usageEveryHours? }` (apiKey: trimmed, no spaces, 8..512; `null` clears) | same as GET                                                                                                                                                                         |
| POST   | `/whatsapp/channels/:id/joint-credit-line/share`   | —                                                                                                                            | channel admin row                                                                                                                                                                   |
| POST   | `/whatsapp/channels/:id/joint-credit-line/disable` | `{ reason }` (3..200)                                                                                                        | channel admin row                                                                                                                                                                   |
| POST   | `/whatsapp/channels/:id/joint-credit-line/enable`  | —                                                                                                                            | channel admin row                                                                                                                                                                   |
| GET    | `/whatsapp/joint-usage`                            | query `accountId?`, `from?`, `to?` (YYYY-MM-DD, ≤ 92 days)                                                                   | `{ rows:[{accountId, accountName, wabaId, day, category, metaVolume, metaCostMicros, capturedMicros, recoveredMicros}], totals:{metaCostMicros, capturedMicros, recoveredMicros} }` |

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
usage job (delta charging idempotent, no double charge on rerun, fixed-price accounts, negative
wallet bell, skips non-JS and Pinnacle); settings route never returns the key.
Frontend: settings card, row actions, usage table, owner texts.

## Out of scope / owner follow-ups

- Revoke at Meta: needs a Pinnacle revoke API (ask Pinnacle). Until then "Pause" blocks our
  platform only and outside usage is charged to the wallet.
- Moving existing numbers to the joint credit line: not done (owner: existing numbers stay).
