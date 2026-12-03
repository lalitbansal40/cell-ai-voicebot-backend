# Managed WhatsApp numbers (Pinnacle partner API)

A **managed number** is a WhatsApp number onboarded at Pinnacle (our partner, panel `wa1.cell24x7.com`) rather than through our own Embedded Signup. Every API call for it goes to **Pinnacle's API**; every event for it arrives on our **Pinnacle webhook**. Customers see a normal number with a "Managed" badge. Messages, templates, media, the business profile, the inbox, campaigns and WhatsApp AI / team calling all work unchanged.

Plan: `docs/prompts/PINNACLE_PROVIDER_PROMPT.md`. Sign-off: `docs/phases/PINNACLE_SIGNOFF.md`.

## How it works

1. **Onboarding at Pinnacle.** The customer is onboarded in Pinnacle's panel. The WABA appears under _Tech Provider → Tech Provider Customers_.
2. **Credit line.** In the same panel, request the **credit line** for the WABA. Meta then bills Pinnacle, Pinnacle bills our wallet, and we charge the customer from their wallet (platform pays Meta).
3. **Add managed number (superadmin).** We check the key with Pinnacle (`getuserdetails`) and read the WABA and number details through Pinnacle. Then we call Pinnacle `setwebhook` with our URL and a secret header, and read it back with `getwebhook`. If the read-back doesn't match, nothing is saved.
4. **Running.** Callbacks reach `POST /api/v1/webhooks/pinnacle/{channelId}`; they are Meta's payload, unchanged. From here, events go through the same store, queue and handlers as Meta's own webhooks.

| What                              | Where                                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client                            | `src/core/meta/pinnacle.client.ts` (`createPinnacleClient`): Meta's Graph paths under `https://partnersv1.pinbot.ai/v3`, header `apikey`; calls on `PINNACLE_VOICE_BASE_URL` |
| Fake                              | `src/core/meta/fake-pinnacle.ts`. Key `pin_test_…` = valid, `pin_bad_…` = invalid, `pin_low_…` = "Insufficient Balance" on sends / calls                                     |
| Per-number routing                | `clientFor(ctx, channel)` in `src/modules/whatsapp/context.ts`; guard test `src/core/meta/routing.guard.test.ts`                                                             |
| Webhook                           | `src/modules/whatsapp/pinnacle-webhooks.*`; shared ingest `ingestEnvelope` in `webhooks.service.ts`                                                                          |
| Add / key / webhook / credit line | `connectManaged`, `replaceManagedKey`, `resetManagedWebhook`, `setManagedCreditLine` in `whatsapp.service.ts`                                                                |
| Health                            | `syncChannel` → `syncManaged` (daily health pass and "Sync")                                                                                                                 |
| Balance alerts                    | `src/modules/whatsapp/provider-alerts.ts`                                                                                                                                    |

## Runbook — add a managed number

**Before you start:** WhatsApp must be enabled and `APP_URL` must be the public https API URL. Production enables Pinnacle automatically; non-production can opt out with `PINNACLE_ENABLED=false`. The public URL is part of the webhook Pinnacle calls.

1. **In Pinnacle's panel:**
   - _Whatsapp → Manage Accounts_: copy the **WABA ID** and the **phone number ID**.
   - _Admin → Manage API Keys_: copy the number's **API key**.
   - _Tech Provider → Tech Provider Customers_: check the **Credit-line request** column. It shows NA, requested, or approved.
2. **On our platform:** Admin → Accounts → the customer → WhatsApp → **Add managed number (Pinnacle)**.
   - Enter a label, the WABA ID, the phone number ID and the API key.
   - Under "Credit line at the partner", pick **Active** only if the panel shows the credit line as approved; otherwise pick **Requested**.
3. **Submit.** The dialog checks the key and sets the webhook.
   - **Active:** the number is **Connected**.
   - **Requested:** it is **Action needed — billing is being activated**. Sends and calls are blocked until you switch the credit line to **Active**.
4. **Check:**
   - The number card shows "Webhook set" with a time.
   - Send one test message (with the owner's permission).

### Other actions (number card, superadmin only)

- **Replace API key:** after Pinnacle issues a new key. The new key is checked and the webhook is set with it.
- **Reset webhook:** gives the number a new secret and sets the webhook again. Use it after someone changed the callback in Pinnacle's panel (_Whatsapp → Multiple Callback_). The daily health pass also re-sets the webhook once by itself.
- **Credit line Requested / Active:** mirrors the panel. Switch to Active only after Pinnacle approved it.
- **Disconnect:** we clear our webhook at Pinnacle (best effort) and wipe the key. The number stays in Pinnacle's panel.

### Revoking the credit line

Revoking is done in Pinnacle's panel or through their revocation API. We never call it. **A revoke applies to every WABA of the business portfolio and can't be undone.** After a revoke, switch the number to **Requested**, or disconnect it.

## Registration

A number Meta still shows as **Pending** isn't registered on the Cloud API. When it is added, we register it through the partner at once with the platform PIN (`WHATSAPP_REGISTER_PIN`, built-in default — nothing to set on the server). If that fails, the number card shows **Register number**. If the number already has its own two-step PIN, the card asks for it (**Enter PIN**). The same applies to numbers connected through Embedded Signup.

## Status reasons

| Reason code                    | Shown to the owner                         | What to do                                                                                                            |
| ------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `partner_credit_line_pending`  | Billing for this number is being activated | Approve the credit line in the panel → switch to **Active**                                                           |
| `provider_key_invalid`         | Needs attention from support               | **Replace API key**                                                                                                   |
| `provider_number_missing`      | Needs attention from support               | The key no longer lists the number: replace the key, or check the number in the panel                                 |
| `provider_webhook_mismatch`    | Needs attention from support               | **Reset webhook**; check _Multiple Callback_ in the panel                                                             |
| `register_at_partner`          | Being registered                           | **Register number** on the number card (uses `WHATSAPP_REGISTER_PIN`), or register in Pinnacle's panel, then **Sync** |
| `pin_required`                 | Enter PIN                                  | The number has its own two-step PIN: enter it in **Enter PIN**                                                        |
| calling `provider_unsupported` | Pinnacle refused calling (its words shown) | Ask Pinnacle to enable WhatsApp Voice (_Admin → Whatsapp Voice Requests_), then **Read again** and turn calling on    |

## Partner balance

When Pinnacle answers "Insufficient Balance":

- the message or call **fails**; the bubble reads "The partner account balance is low — contact support";
- the message is **not** retried;
- wallet holds are released;
- superadmins get the **"Partner WhatsApp balance is low"** bell, at most once an hour;
- the number stays connected.

Top up the Pinnacle wallet, then resend.

## Not available for managed numbers

- Coexistence (WhatsApp Business app) numbers.
- Two-step PIN register from our side.
- Our Meta credit line.
- Meta pricing / call analytics reconciliation: these numbers are skipped, because Pinnacle bills us.
- Embedded Signup from our dashboard. Managed numbers are only added by superadmins.

## Admin API

All routes below are superadmin only, refused while impersonating, and answer `503 WA_PROVIDER_NOT_CONFIGURED` when `PINNACLE_ENABLED` is off.

- `POST /api/v1/admin/accounts/{id}/whatsapp/managed-numbers` with body `{ label, wabaId, phoneNumberId, apiKey, creditLine: "partner_pending" | "partner_active" }` → `201 { channel, outcome }`. Errors:
  - `PINNACLE_KEY_INVALID` (422)
  - `PINNACLE_NUMBER_NOT_ON_KEY` (422)
  - `WHATSAPP_NUMBER_IN_USE` (409)
  - `PINNACLE_WEBHOOK_NOT_SET` (502; nothing saved)
  - `WA_PROVIDER_ERROR` (502)
- `POST /api/v1/admin/whatsapp/channels/{id}/managed/api-key` with body `{ apiKey }`.
- `POST /api/v1/admin/whatsapp/channels/{id}/managed/webhook`.
- `POST /api/v1/admin/whatsapp/channels/{id}/managed/credit-line` with body `{ status }`.
- `GET /api/v1/admin/whatsapp/status` → `pinnacle { enabled, baseUrl, voiceBaseUrl }`.
- `GET /api/v1/admin/accounts/{id}` → per number: `provider`, `managed`, `pinnacle { keyLast4, webhookUrl, webhookSetAt, keyCheckedAt, lastBalanceErrorAt }`. The response never contains the key or the secret.

**Webhook (public):**

- `POST /api/v1/webhooks/pinnacle/{channelId}`, header `x-cell-webhook-secret`:
  - `403 PINNACLE_WEBHOOK_FORBIDDEN` when the secret is wrong or missing;
  - `404` for an unknown or disconnected number;
  - changes for another number are dropped.
- `GET` on the same path answers `ok`.
- Meta's own deliveries for a managed number are dropped. The same event arriving on both paths is stored once (idempotency key).

**Dev (fake provider):** `POST /api/v1/dev/meta/managed-number` returns a fake number and its `pin_test_…` key to try the dialog.

## Env

| Variable                  | Default                                    | Notes                                                                                                |
| ------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `PINNACLE_ENABLED`        | `true` in production with WhatsApp enabled | Non-production only: set `false` to opt out                                                          |
| `PINNACLE_BASE_URL`       | `https://partnersv1.pinbot.ai`             | https in production                                                                                  |
| `PINNACLE_VOICE_BASE_URL` | = base                                     | WhatsApp Voice host. **Ask Pinnacle for the production host** (their doc shows a test load balancer) |
| `PINNACLE_TIMEOUT_MS`     | `15000`                                    | 2000–60000                                                                                           |
| `WHATSAPP_REGISTER_PIN`   | built-in platform PIN                      | 6-digit two-step PIN used to register numbers; override only if needed                               |

## Open with Pinnacle

1. ~~Production host of the WhatsApp Voice API.~~ Answered (WPC, Dec 2026): the same host as messages, `https://partnersv1.pinbot.ai/v3`.
2. **Are `calls` webhooks relayed by `setwebhook`?** Not seen yet. The `calls` events of 1 Dec 2026 came from Meta directly (Meta direct was on). On 3 Dec, with Meta direct off and calling on through Pinnacle, an incoming call rang the phone but no `calls` event reached our callback (messages and `account_settings_update` did). Until Pinnacle relays them, use **Call events Meta se lo** (WCE, below).
3. ~~SDP passthrough both ways?~~ Yes, per the Voice Wrapper document (`session.sdp` on `connect`, `pre_accept`, `accept`).
4. Exact paths for phone number and profile reads (`/v3/business/{id}`), block users and media delete.
5. Rate limits per key and number.
6. Does `setwebhook` override the panel's _Multiple Callback_, and is it allowed for numbers onboarded through their Embedded Signup? Does `getwebhook` echo our headers? We accept the read-back without headers.
7. Callback source IPs.
8. Pricing / conversation analytics for reconciliation.

## Switch a managed number to Meta direct (SAC-T11)

Calls and messages of a managed number go through Pinnacle's API. To use the Meta Graph API directly (our app's token, our webhook, WhatsApp calling over Graph), the number can switch on the same channel row — inbox, campaigns and scheduled calls keep their ids.

1. The partner credit line must be **active** (`partner_active`): it keeps paying Meta after the switch (our own credit line is never attached).
2. Number card → **Switch to Meta direct** → our Embedded Signup popup (with the Partner Solution ID) for the **same** WABA and number. Another WABA / number → `422 WHATSAPP_SWITCH_MISMATCH`.
3. The server exchanges the code, subscribes our app to the WABA and checks the webhook (`webhookCheck`), sets `provider: meta`, keeps the credit line as `attached`, clears Pinnacle's webhook for the number (best effort, so events don't arrive twice) and archives the partner facts (`pinnacleArchived`, key last 4 only). Audit `whatsapp.channel_switched_to_meta`.
4. A failed popup / code leaves the managed number exactly as it was.

API: `POST /api/v1/whatsapp/channels/{id}/switch-to-meta` `{ code, wabaId, phoneNumberId, mode? }` (`whatsapp.manage`).

Open question for Pinnacle: when a WABA is subscribed to both apps, Pinnacle must not answer `calls` events of a switched number.

## Calls via Pinnacle (WPC)

A managed number's WhatsApp calls (incoming and outgoing, team and AI) run over Pinnacle's **WhatsApp Voice Wrapper API** with the number's API key — the default, no Meta App Review needed. [ADR 0055](../adr/0055-calls-via-pinnacle.md).

| Action                                 | Request (host `PINNACLE_VOICE_BASE_URL` = `PINNACLE_BASE_URL`, `/v3`, header `apikey`)                     | Doc §    |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------- |
| Start a call                           | `POST /{phone_number_id}/calls` `action: connect`, `session { sdp_type: offer, sdp }`                      | 2.9      |
| Pre-accept / accept an incoming call   | `POST /{phone_number_id}/calls` `action: pre_accept` / `accept`, **`to` (the caller)**, `session` (answer) | 2.6–2.7  |
| Reject                                 | `POST /{phone_number_id}/calls` `action: reject` (assumed — not in the doc)                                | —        |
| End                                    | `POST /{phone_number_id}/calls` `action: terminate`                                                        | 2.8      |
| Turn calling on / off, hours, callback | `POST /{phone_number_id}/settings` with the **whole** `calling` object                                     | 3.1, 3.3 |
| A customer's call permission           | `GET /{phone_number_id}/call_permissions?user_wa_id=…`                                                     | 3.2      |
| Permission request / call button       | normal `/messages` and `/message_templates` (relayed as for any message)                                   | 1–2.5    |

- **Settings are write-only.** Pinnacle has no `GET /settings`, so our panel shows the values **last set from here** ("Set from here …"). Every write sends the whole `calling` object (status, icon, call hours with time zone, callback permission). Hours set in Pinnacle's panel are overwritten by ours. A relayed `account_settings_update` updates our row.
- **Read again** checks the key (`getuserdetails`) and our webhook (`getwebhook`), and clears an old "partner doesn't support" mark — it never reads settings.
- **Errors:** Pinnacle's `{ status: "failed", message }` on a settings write → `502 WA_PARTNER_CALLING_FAILED` with its words; a 404 → calling `unavailable / provider_unsupported` with its words (ask Pinnacle to enable WhatsApp Voice, then Read again). Numbers in its messages are masked.
- **Test calling API** (read-only, no call placed): key, webhook, calls API reachable (a `terminate` of a call id that doesn't exist — an answer about the call id = reachable; 401 = key refused; 404 = no calls API), settings (info), customer permission (with a number).
- `call_permissions`: we send `user_wa_id` as digits; if Pinnacle refuses the parameter, the client retries once with `+digits` and keeps that form.
- Server: `PINNACLE_VOICE_BASE_URL` must be **unset** (or `https://partnersv1.pinbot.ai`) — never the test load balancer of the document.

### Call events from Meta, calls via Pinnacle (WCE)

If Pinnacle doesn't relay `calls` webhooks (incoming calls ring the phone but no card appears, and Webhook health shows no `calls`), the number can take **only the call events** from Meta directly while every call action stays on Pinnacle:

1. Number details → **Calls on this number** → **Call events Meta se lo**. Same popup / System User token as Meta direct (below), with `mode: events`.
2. Steps: token, same WABA / number, our app subscribed to the WABA, `calls` field on the app webhook. Calling at WhatsApp is **not** touched (no `calling_on` step).
3. From then on Meta's `calls` / `account_settings_update` for the number are kept from `/webhooks/meta` (the relay's `calls` copies are dropped, so a call is never handled twice). Pre-accept / accept / reject / terminate / connect, call settings and call permissions still go to **Pinnacle's API** with the number's key — no Meta App Review needed for these.
4. A broken event feed (token refused, unsubscribed) marks `metaCalling.status = error` but does **not** make calling unavailable; **Check / Fix** repairs it. **Meta call events off** unsubscribes our app and leaves calling as it is.

API: `POST /whatsapp/channels/{id}/meta-calling` with `mode: "events"` (default `calls`); the channel's `metaCalling.mode` tells which.

## Calls via Meta direct, messages on the partner (PMC) — optional

**Optional** since WPC: calls run over Pinnacle by default (above). A managed number can still keep **everything else** on Pinnacle (messages, templates, campaigns, media, profile, credit line) and run **only calls** over the Meta Graph API with our app's token — this needs Meta App Review (Advanced access) and, on a partner credit line, a Multi-Partner Solution. [ADR 0053](../adr/0053-managed-number-meta-direct-calling.md).

1. Number details → **Calling** → **Calling on karo (Meta direct)**. Our Embedded Signup popup opens. Pick the **same** WABA and number (the dialog shows its last 4 digits). A superadmin in Full access, or on the admin route, can instead paste a **System User token** that has the WABA assigned (Advanced).
2. The server checks the token (valid, `whatsapp_business_management` + `whatsapp_business_messaging`, this WABA, this number), subscribes our app to the WABA, makes sure the app webhook has `calls`, and turns calling ON at WhatsApp. Each step shows ✅ / ❌. A failed step can be retried with **Check / Fix** (the token is kept).
3. From then on:
   - Meta sends this number's `calls` and `account_settings_update` straight to `/api/v1/webhooks/meta`. Its messages and statuses from Meta are ignored, because they come through the relay.
   - The relay's `calls` copies are dropped.
   - Call control and calling settings use Graph.
4. **Calling off** removes the token. Our app leaves the WABA when no other number of ours uses it. Calling can also be turned off at WhatsApp. The number's calls go back to Pinnacle (calling **off** until turned on there from our panel).
5. A token Meta stops accepting turns the number to `error`: calling becomes unavailable, owners get the bell `whatsapp.meta_calling_broken`, and healthwatch raises `wa-meta-calling-broken`.

Meta bills the calls to the WABA's payment method, the partner's credit line. Our wallet charges calls as before.

API:

- `GET` / `POST` / `DELETE /api/v1/whatsapp/channels/{id}/meta-calling`, plus `POST …/meta-calling/check` (`whatsapp.manage`; 6 / 10 min / number).
- Admin twins under `/api/v1/admin/whatsapp/channels/{id}/meta-calling`.
- Env `WA_META_CALLING_ENABLED`.

Tell Pinnacle that our app is also subscribed to the WABA. They must not answer or terminate its calls.

# Meta direct calling troubleshooting

Managed Pinnacle numbers can route calls directly through Meta while messaging stays on Pinnacle. When direct calling is enabled, use the number's **Test calling API** read-only checks, then inspect Call details or Admin → WhatsApp → Meta call errors for the operation, Meta code/message and trace id. A failed inbound `pre_accept` no longer blocks team/AI ringing; failures to accept still end the call and are recorded.

## Partner API reference (superadmin) (PIN)

Superadmins can see the Pinnacle partner API for an account's managed numbers, with the API key configured on each number.

- **Where:**
  - Admin → Accounts → account → WhatsApp → managed number → **Partner API**.
  - In a Full-access login-as on that account: Settings → API keys → **Partner API (Pinnacle) — superadmin only**.
  - Never on the public `/api/docs`, never for the customer's owner / admins, a View login-as or resellers. The backend refuses everyone else (`AUTH_FORBIDDEN`).
- **When:** the account has a managed number (not disconnected) with an API key. Otherwise the panel says how to add one.
- **What it shows:**
  - the base URL (`PINNACLE_BASE_URL` + `/v3`) and the voice URL;
  - the `apikey` header, the WABA id and phone number id;
  - our callback URL + header name (the secret is never shown);
  - the error body format;
  - every endpoint we use (Key, Callback, Number, Profile, Messages, Templates, Media, Register; Calling marked as not carried by the partner), each with a body / answer example and a ready **curl** (`$PINNACLE_KEY`).
- **Reveal key:**
  - needs your own password (+ two-step code);
  - shown for 60 s, then masked again;
  - 5 per hour, `Cache-Control: no-store`;
  - audit `whatsapp.managed_key_revealed` (last 4 only);
  - five wrong passwords lock it for 15 minutes.
- **Try it:**
  - read-only operations only (`getuserdetails`, `getwebhook`, number, numbers of the WABA, profile, templates list), run by our server with the number's key, so the key never reaches the browser;
  - phone-like numbers in the answer are masked;
  - 20 per 10 minutes per superadmin;
  - audit `whatsapp.partner_api_called`;
  - write operations are shown as curl only.

API (internal, superadmin): `GET /api/v1/admin/accounts/{id}/partner-api`, `POST /api/v1/admin/whatsapp/channels/{id}/partner-api/reveal` `{ password, code? }`, `POST /api/v1/admin/whatsapp/channels/{id}/partner-api/try` `{ endpointId }`. The same under `/api/v1/whatsapp/…` for a superadmin in full access.
