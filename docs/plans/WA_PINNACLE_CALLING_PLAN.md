# WhatsApp calling on managed (Pinnacle) numbers — completion plan (WPC)

3 Dec 2026. Goal: incoming and outgoing WhatsApp calls (AI and team) on a managed number run
**through Pinnacle's API with the number's API key**, without "Calls via Meta direct" and
without Meta App Review. Meta direct stays as an option, untouched.

Source: Pinnacle's "WhatsApp Voice Wrapper API Document" (Downloads, Dec 2026), the code on
`main` (backend `78d2105`, frontend `c6bddec`) and the panel screenshots of 1 Dec 2026.

---

## 0. Facts (checked)

### 0.1 Pinnacle Voice Wrapper API (their document)

- **Host:** the doc shows only a test load balancer. The owner confirmed that production uses the
  **same host as messages**: `https://partnersv1.pinbot.ai/v3`. Our `PINNACLE_VOICE_BASE_URL`
  defaults to `PINNACLE_BASE_URL`, so **no env change** (it must stay unset, or equal the base, on the server).
- **Header:** `apikey: <number key>`, JSON.
- **Errors:** `{ "code": 100, "status": "failed", "message": "Insufficient Balance" }`. These can come with HTTP 200.
- **Endpoints** (Graph-identical paths and bodies):

  | #   | Doc §   | Method + path                                          | Body / query                                                                                                                | Our client method                     |
  | --- | ------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
  | 1   | 2.9     | `POST /{phone_number_id}/calls`                        | `{ messaging_product, to, action: "connect", session: { sdp_type: "offer", sdp }, biz_opaque_callback_data }`               | `startCall`                           |
  | 2   | 2.6     | `POST /{phone_number_id}/calls`                        | `{ messaging_product, to, action: "pre_accept", call_id, session: { sdp_type: "answer", sdp } }`                            | `preAcceptCall`                       |
  | 3   | 2.7     | `POST /{phone_number_id}/calls`                        | `… action: "accept", call_id, session, biz_opaque_callback_data`                                                            | `acceptCall`                          |
  | 4   | 2.8     | `POST /{phone_number_id}/calls`                        | `{ messaging_product, call_id, action: "terminate" }`                                                                       | `terminateCall`                       |
  | 5   | —       | (reject is not in the doc)                             | `… action: "reject"`                                                                                                        | `rejectCall` — assume Graph-identical |
  | 6   | 3.1     | `POST /{phone_number_id}/settings`                     | `{ calling: { status: "ENABLED", call_icon_visibility, call_hours{…}, callback_permission_status } }` → `{ success: true }` | `updateCallingSettings`               |
  | 7   | 3.3     | `POST /{phone_number_id}/settings`                     | same, `status: "DISABLED"`                                                                                                  | `updateCallingSettings`               |
  | 8   | 3.2     | `GET /{phone_number_id}/call_permissions?user_wa_id=…` | the doc shows `user_wa_id=+91…` (with `+`)                                                                                  | `getCallPermissions`                  |
  | 9   | 2.2–2.5 | `POST /{phone_number_id}/messages`                     | interactive `call_permission_request` / `voice_call`, or a template with a `call_permission_request` component              | `sendMessage` (already relayed)       |
  | 10  | 1.1–1.2 | `POST /{waba_id}/message_templates`                    | templates with a `call_permission_request` component or a `voice_call` button                                               | `createTemplate` (already relayed)    |

- **There is no `GET /{phone_number_id}/settings`** (no way to read the calling settings back).

### 0.2 Our code today (why calls can't work through Pinnacle)

| #   | Where                                                                                          | What happens                                                                                                                                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | `settings.service.ts` `syncCalling` (l. 200–264)                                               | Reads `GET /settings`. Pinnacle has none → error → `markPartnerUnsupported` → `calling.status = unavailable`, `unavailableReason = provider_unsupported`. Runs on **Read again**, the **daily job** (l. 575), after **connect**, and on **`account_settings_update`** (l. 559). So every sync relocks the number. |
| B2  | `settings.service.ts` `updateCalling` (l. 387–451)                                             | After the `POST /settings` write it calls `syncCalling(…, { throwOnError: true })` to compare the read-back → fails on Pinnacle → `WA_PROVIDER_UNSUPPORTED`. **Calling can never be turned ON** from our panel.                                                                                                   |
| B3  | `readiness.ts` (l. 270–288, `BLOCKING_KEYS` l. 47–53)                                          | For a managed number the item `meta_direct` is **blocking** while Meta direct is off ("The partner can't carry calls"). Turning calling on is refused by readiness.                                                                                                                                               |
| B4  | `calls.service.ts` l. 1640–1643, `dial-guard.ts` l. 57–60, `permissions.service.ts` l. 256–257 | Inbound calls are refused (`calling_restricted`), outbound and permission requests are blocked, whenever `calling.status !== 'enabled'`. A consequence of B1–B3.                                                                                                                                                  |
| B5  | `meta-calling.service.ts` l. 426–435                                                           | Turning Meta direct **off** sets `unavailable / provider_unsupported` with "The WhatsApp partner doesn't support calling on this number".                                                                                                                                                                         |
| B6  | `diagnose.service.ts` l. 81–91                                                                 | "Test calling API" never calls Pinnacle; every step prints `provider_unsupported`.                                                                                                                                                                                                                                |
| B7  | `errors.ts` `isPartnerCallingUnsupported` (l. 116–124)                                         | Any partner 404 = "unsupported". The real Pinnacle answer is not stored.                                                                                                                                                                                                                                          |
| B8  | `fake-pinnacle.ts` l. 149                                                                      | The fake answers `getPhoneSettings`, unlike the real Pinnacle → tests pass while production fails.                                                                                                                                                                                                                |
| B9  | Frontend `MetaCallingSection.tsx`, `meta-calling-texts.ts`, `whatsapp-calling/labels.ts`       | Texts "Partner (Pinnacle) calls nahi chala sakta… sirf calls Meta se chalengi", chip "Calls off (partner)", alert "The partner can't carry calls — turn on Meta direct".                                                                                                                                          |
| B10 | `partner-api.catalogue.ts` l. 265–293, `docs/integrations/pinnacle.md` l. 150–152              | Say "The partner doesn't carry WhatsApp calling".                                                                                                                                                                                                                                                                 |

### 0.3 What already works (keep it)

- Call actions go to Pinnacle when Meta direct is off (`context.ts` `callingClientFor` → `clientFor` → `pinnacle.client.ts` l. 248–256, `voice` host = base).
- Pinnacle relays `calls` webhooks to our `/webhooks/pinnacle/:channelId`. "calls: 8" was seen on 1 Dec. When Meta direct is off they are kept (`webhooks.service.ts` l. 295).
- Incoming fast path picks the active number (WCF fix). Partner errors (`status: failed`, balance) are mapped (PN-T2/T6).
- Tests `tests/calls-wa/pinnacle-calls.test.ts`: inbound AI, team→AI, outbound connect, balance-low.
- Our WebRTC media server: "Call audio ready on this server" ✅.

---

## 1. Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Pinnacle calling = first-class.** A managed number with Meta direct off is "calls via partner". `meta_direct` is no longer a blocking readiness item; it becomes an optional, non-blocking info item.                                                                                                                                                                   |
| D2  | **Write-only settings on Pinnacle.** For `via === 'pinnacle'`, never `GET /settings`. Our row is the truth. It is set from the `POST /settings` answer (`success: true` → applied) and from relayed `account_settings_update` / `calls` webhooks. No read-back comparison (`readBackMismatch`) for Pinnacle.                                                              |
| D3  | **Full body on Pinnacle writes.** Every `POST /settings` sends the whole `calling` object (status, `call_icon_visibility`, `call_hours` with weekly hours + timezone, `callback_permission_status`) merged from our row + the patch, like their doc. Graph accepts partial bodies; Pinnacle's doc only shows full ones.                                                   |
| D4  | **"Unsupported" only on a clear answer.** `provider_unsupported` is set only when a **write or call action** gets a 404 / "not supported" from Pinnacle. A failed read never sets it. The real Pinnacle answer (`httpStatus`, `code`, `message`, max 300 chars, numbers masked) is stored in `calling.lastError` and shown.                                               |
| D5  | **"Read again" on Pinnacle** = check the key (`getuserdetails`) and webhook (`getwebhook`), clear a stale `provider_unsupported`, keep `status` as last written. Text: "Pinnacle can't report call settings; shown as last set from here".                                                                                                                                |
| D6  | **Existing rows** (`provider: pinnacle`, Meta direct off, `unavailableReason: provider_unsupported`) are fixed **lazily**: the next Read again / daily job / page view resets them to `disabled` with `unavailableReason: null`. No migration.                                                                                                                            |
| D7  | **Turning Meta direct off** (B5) leaves calling `disabled` (not `unavailable`). The owner turns it on through Pinnacle.                                                                                                                                                                                                                                                   |
| D8  | **Test calling API on Pinnacle** (read-only, no call placed): key (`getuserdetails`), webhook (`getwebhook` URL matches), calls API reachable (`terminate` on a dummy call id: a 4xx "invalid call id" = reachable ✅; 404 path = ❌; 401 = key ❌), permission (`GET call_permissions` when a customer number is given). Each step shows the real HTTP status + message. |
| D9  | `getCallPermissions` on Pinnacle sends `user_wa_id` as digits (Graph form). If the live check returns a 4xx about the format, retry once with `+digits` and keep whichever works (constant in the client).                                                                                                                                                                |
| D10 | Ship like the other phases: tag `[WPC]`, conventional lowercase commits, no env change, no migration, both mains + the client repo through `scripts/sync-client-repo.sh`.                                                                                                                                                                                                 |

---

## 2. Backend tasks

### WPC-T1: Pinnacle client and fake

1. `pinnacle.client.ts`:
   - `getPhoneSettings` → reject with `providerUnsupported('read call settings')`. Add a code comment: no GET in the Voice Wrapper doc.
   - `updateCallingSettings` stays on the voice host (= base).
   - Settings and `getCallPermissions` go to the `voice` client (same host today; keeps a future split possible).
   - `rejectCall` stays (assumed Graph-identical; noted in docs).
2. `fake-pinnacle.ts`: `getPhoneSettings` fails like the real one; `updateCallingSettings` records the body and answers `{ success: true }`; `failNext` covers the call ops; `pin_low_` keeps "Insufficient Balance".
3. `pinnacle.client.test.ts`: paths, header, bodies of connect / pre_accept / accept / terminate / settings (full body) / call_permissions; an HTTP 200 `status: failed` → partner error.

### WPC-T2: settings service (B1, B2, D2–D6)

1. `syncCalling`: when `via === 'pinnacle'`, call a new `syncPartnerCalling(channel)` instead of `GET`:
   - key + webhook check via the PN health helpers;
   - stale `provider_unsupported` → `status: 'disabled'` (or keep `enabled` if it was enabled), `unavailableReason: callingUnavailableReason(channel)`;
   - `calling.syncedAt = now`, `calling.source = 'partner_write'` (additive field; UI text D5);
   - never throw "unsupported" from here.
2. `updateCalling` on Pinnacle:
   - build the full body (D3) from our row + patch;
   - a `success` answer → save the patch; no `syncCalling` read-back; no `readBackMismatch`;
   - partner `status: failed` → store the real message (D4) and throw `WA_PARTNER_CALLING_FAILED` (new code, 502, "Pinnacle refused the change: <message>");
   - a 404 / unsupported **on the write** → `markPartnerUnsupported` with the real message (D4).
3. `isPartnerCallingUnsupported` keeps its meaning, but only writes / call actions call it (D4).
4. The `account_settings_update` handler (l. 559) on Pinnacle: apply the webhook's calling fields directly (status / icon / hours / restrictions in the payload) instead of re-reading.
5. Daily job (l. 575): on Pinnacle numbers run `syncPartnerCalling` (no GET).
6. Tests (`tests/calls-wa/pinnacle-calling-settings.test.ts`, new):
   - enable → `POST` full body, status `enabled`, no GET;
   - partner `failed` → 502 with Pinnacle's message, status unchanged;
   - write 404 → `unavailable / provider_unsupported` + message;
   - Read again on a stale `provider_unsupported` row → `disabled`;
   - the daily job never marks unsupported;
   - `account_settings_update` relayed → row updated.

### WPC-T3: readiness (B3, D1)

1. `meta_direct` leaves `BLOCKING_KEYS`. Readiness for Pinnacle:
   - item `partner_calling`:
     - ok = key valid + webhook set + `unavailableReason !== 'provider_unsupported'`;
     - detail "Calls via Pinnacle (partner API)";
     - fix: "Ask Pinnacle to enable WhatsApp Voice (Admin → Whatsapp Voice Requests)" when unsupported;
   - item `meta_direct` (non-blocking, info): "Optional: calls via Meta direct".
2. `BLOCKING_KEYS` gets `partner_calling` instead of `meta_direct`.
3. Test: a Pinnacle number with key + webhook + media is ready to enable; with `provider_unsupported` it isn't.

### WPC-T4: call paths (B4 check, no behaviour change expected)

1. Re-check the inbound gate (`calls.service.ts` l. 1640), `dial-guard.ts`, `permissions.service.ts` and `scheduled.service.ts` with a Pinnacle number `enabled`. Everything goes through `callingClientFor` → Pinnacle.
2. Permission request on Pinnacle:
   - interactive `call_permission_request` in the 24 h window;
   - outside the window, the approved permission template (already via `sendMessage` relay);
   - `GET call_permissions` (D9).
3. Pinnacle errors on call actions:
   - `pre_accept` / `accept` failed → the call ends with the partner reason and is stored in `metaCallErrors` (WCF) with `via: 'pinnacle'` and the real message;
   - "Insufficient Balance" keeps the PN-T6 behaviour.
4. Tests: extend `pinnacle-calls.test.ts`:
   - an `enabled` Pinnacle number after T2 (no Meta direct) answers an inbound call end-to-end;
   - an outbound call after permission granted;
   - a permission request (interactive) goes to the partner;
   - accept failed → call failed with the partner message, error row stored.

### WPC-T5: Meta direct off (B5, D7)

1. `meta-calling.service.ts` disable: set `calling.status: 'disabled'`, `unavailableReason: null`, `lastError: null`.
2. Test.

### WPC-T6: Test calling API on Pinnacle (B6, D8)

1. `diagnose.service.ts`: a Pinnacle branch with steps:
   - `token` (key);
   - `webhook`;
   - `send` (calls API reachable);
   - `settings` ("write-only at the partner — shows the last state set here");
   - `permission` (optional).
     Each step has the real HTTP status, partner code and message (masked).
2. `calling-api.schema.ts`: step detail text; no new step keys.
3. Tests: the fake's `terminate` on the dummy id → reachable ✅; `pin_bad_` → token ❌; a path 404 → send ❌ with the message.

### WPC-T7: errors, catalogue, docs (B7, B10)

1. Error code `WA_PARTNER_CALLING_FAILED`; `docs/conventions/error-codes.md`; catalogue count test.
2. `partner-api.catalogue.ts` group "Calling":
   - connect / pre_accept / accept / reject / terminate / settings write (no Try it — they change state or need a live call id);
   - `call_permissions` GET (Try it with `user_wa_id` input is **out of scope**; documented only);
   - remove the "doesn't carry calling" notes.
3. `docs/integrations/pinnacle.md`:
   - a "Calls via Pinnacle" section (the endpoint table above, write-only settings, Read again meaning, Test calling API steps, error texts);
   - open questions 1–3 answered;
   - "Pinnacle carries no calling" removed;
   - the Meta direct section marked "optional".
4. ADR `docs/adr/0055-calls-via-pinnacle.md`: why write-only settings and why `meta_direct` stopped being required. It supersedes the "partner can't call" part of ADR 0053.
5. `docs/ops/incidents.md`: a row "Managed number calls fail via Pinnacle" (check: Test calling API steps; Pinnacle panel Voice request status; balance).
6. CHANGELOG (backend).

---

## 3. Frontend tasks

### WPC-T8: texts and the calling section (B9)

1. `MetaCallingSection.tsx` / `meta-calling-texts.ts`:
   - Meta direct **off**: "Calls run through Pinnacle (partner API). Meta direct is optional." with chip **"Calls via Pinnacle"** (not "Calls off (partner)");
   - button "Calling on karo (Meta direct)" moves under "Advanced / optional";
   - Meta direct **on**: unchanged.
2. `whatsapp-calling/labels.ts`:
   - `provider_unsupported` text: "Pinnacle refused calling on this number: <message>. Ask Pinnacle to enable WhatsApp Voice.";
   - the info alert "turn on Meta direct" is shown only when Pinnacle really refused.
3. Calling card on Pinnacle:
   - "Read from WhatsApp …" → "Set from here … (Pinnacle can't report call settings)";
   - **Turn calling on** works (no Meta direct needed);
   - errors show Pinnacle's message.
4. Readiness list: new item labels (`partner_calling`, optional `meta_direct`).
5. Test calling API dialog: step texts for Pinnacle (real status/message).
6. Partner API panel: the Calling group shows the real endpoints.
7. `npm run gen:api` after the backend schema changes.
8. Tests: `meta-calling.test.tsx` (Pinnacle texts, no Meta-direct push), calling card enable on Pinnacle, readiness labels, diagnose dialog texts.
9. CHANGELOG (frontend).

---

## 4. Checks (both repos, once each)

1. **Backend:**
   - `prettier --check src tests docs`, `eslint --max-warnings=0`, `tsc --noEmit`;
   - `gen:openapi`, `gen:postman`, `docs:audit` (0 problems);
   - new tests first, then the full suite in groups of 8 (`--maxWorkers=4`). Known clock failures: `tts-cache` purge, `whatsapp-campaigns` recurrence.
2. **Frontend:** `gen:api`, eslint, `tsc -b`, full suite.
3. **Secret grep on the diff:** no API key, no `pin_` real key, no `mongodb+srv`, `sk-`, `Bearer <token>`.
4. **Commits:**
   - `fix(whatsapp-calling): run managed number calls through pinnacle [WPC]` (backend);
   - `fix(whatsapp-calling): calls via pinnacle texts and enable flow [WPC]` (frontend);
   - `docs(wpc): …`.
5. **Push and release:** push both mains, then `scripts/sync-client-repo.sh main main --dry-run`, then the real run. Note the tag.
6. **Tell the client team:**
   - pull + rebuild;
   - **`PINNACLE_VOICE_BASE_URL` must be unset (or `https://partnersv1.pinbot.ai`)**;
   - no other env change, no migration.

---

## 5. Live check (owner present, after deploy)

| #   | Step                                                                          | Expected                                                                                        |
| --- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | Pinnacle panel → Admin → Whatsapp Voice Requests                              | 918779721034 **Complete** (already true on 1 Dec)                                               |
| 2   | NotifyNow → WhatsApp → Cell → Details → Calling → **Read again**              | No "partner doesn't support"; status Disabled; readiness has no blocking red item except prices |
| 3   | Superadmin → WhatsApp billing → Calling rates → import Meta's INR card        | "Calling prices" ✅                                                                             |
| 4   | **Turn calling on**                                                           | ✅ "Calling enabled" (Pinnacle answered `success: true`)                                        |
| 5   | **Test calling API** (customer +91 96641 14023)                               | key ✅, webhook ✅, calls API reachable ✅, permission shows a status                           |
| 6   | Incoming route: team (ring) → call from another phone → **Accept**            | Connects, two-way audio; call record "via partner"                                              |
| 7   | Incoming route: AI → call                                                     | The AI answers and talks                                                                        |
| 8   | Outgoing: contact → Call → (permission request sent) → customer allows → Call | Rings, connects, audio                                                                          |
| 9   | Call record + wallet                                                          | Duration, cost, Meta/partner charge line                                                        |
| 10  | Any failure                                                                   | Popup shows **Pinnacle's** message; screenshot it for the fix                                   |

## 6. Out of scope (noted)

- The "Business profile: Meta returned an error" on the number (a profile read over the relay): a separate fix, after WPC.
- Meta direct (App Review / Multi-Partner Solution): unchanged and optional.
- Pinnacle "Configuration / Business hours" in their panel: our `call_hours` are sent with each settings write (D3); their panel values may be overwritten by ours. Tell the owner.

## 7. Done means

- B1–B10 fixed. A Pinnacle number with Meta direct off can be enabled, answers incoming calls and places outgoing calls through Pinnacle in tests.
- The panel shows Pinnacle's real errors.
- Tests green except the 2 known clock tests. Both mains pushed, client repo released, live check table filled.
