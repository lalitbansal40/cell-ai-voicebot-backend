# Prompt — WhatsApp calls on managed (Pinnacle) numbers through the partner API (WPC)

Plan: [`docs/plans/WA_PINNACLE_CALLING_PLAN.md`](../plans/WA_PINNACLE_CALLING_PLAN.md) (read it fully first).
Repos: `cell-ai-voicebot-backend`, `cell-ai-voicebot-frontend` (branch `main` in both).
Tag for commits and docs: `[WPC]`.

**Goal:** a managed number (`provider: 'pinnacle'`) with "Calls via Meta direct" **off** takes incoming
WhatsApp calls (team and AI) and places outgoing calls through **Pinnacle's Voice Wrapper API**
with the number's API key. This works without Meta App Review. Meta direct stays an optional
alternative and keeps working exactly as today.

Work task by task, in order. After each task: typecheck the touched repo and run that task's tests.
Don't move on with a red test you caused.

---

## 0. Hard constraints (apply to every task)

1. **No env change:**
   - production voice host = message host `https://partnersv1.pinbot.ai`;
   - `PINNACLE_VOICE_BASE_URL` already defaults to `PINNACLE_BASE_URL`;
   - add no new env variable; new numbers / limits go in constants.
2. **No migration.** Existing rows are fixed lazily (D6). New model fields are additive with defaults.
3. **No secrets anywhere:**
   - no Pinnacle key, Meta token, Mongo URI, OpenAI key or JWT secret in code, tests, fixtures, logs, audit meta, docs or commits;
   - partner error messages are stored **masked** (`maskPartnerBody` / `scrubSecrets`, digits ≥ 8 → `…last4`) and cut to 300 chars;
   - the request key is redacted from logs (`metaErrorMeta(err, [token])`, already on `main`).
4. **Meta direct is untouched.** `via === 'meta_direct'` and plain Meta numbers (`via === 'meta'`) behave byte-for-byte as before. Every change is behind `via === 'pinnacle'` (`callingViaOf`, `src/modules/whatsapp/context.ts`).
5. **Tests:**
   - in groups of ≤ 8 files, `--maxWorkers=4` (the in-memory Mongo crashes otherwise);
   - zsh: `setopt nonomatch`;
   - start infra with `npm run infra:up` (open Docker first if it is down);
   - each full suite runs **once** at the end (memory: fewer test runs).
6. **Commits:** conventional, lowercase, tag `[WPC]`, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. lint-staged runs on commit; never `--no-verify`.
7. **Client repo:** only through `scripts/sync-client-repo.sh`. Never force push. Never edit the client clone by hand.
8. Never read or commit credential files (`.env`, `*credentials*.csv`, the Downloads CSVs).
9. Keep existing response shapes. New fields are optional / additive; regenerate OpenAPI + frontend types.

---

## 1. Decisions (final — don't reopen)

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Calls via Pinnacle are first-class:<br>• `meta_direct` leaves `BLOCKING_KEYS`;<br>• a new blocking readiness item `partner_calling` covers Pinnacle numbers;<br>• `meta_direct` stays as a **non-blocking** info item ("optional").                                                                                                                                                                                                                                                                                                                                                                    |
| D2  | **Write-only settings on Pinnacle:**<br>• never call `GET /{phone_number_id}/settings` for `via === 'pinnacle'` (the doc has no GET);<br>• our row is the truth, set from a successful `POST /settings` (`{ success: true }`) and from relayed `account_settings_update` webhooks;<br>• no read-back, no `readBackMismatch` on Pinnacle.                                                                                                                                                                                                                                                               |
| D3  | **Full body** on every Pinnacle settings write:<br>• `calling.status`, `call_icon_visibility`, `call_hours { status, timezone_id, weekly_operating_hours[], holiday_schedule[] }`, `callback_permission_status`;<br>• built from our stored row merged with the patch, in Graph's field names, as in the doc §3.1 / §3.3.                                                                                                                                                                                                                                                                              |
| D4  | `provider_unsupported` is set **only** when a **write or call action** gets a 404 or a partner "not supported" answer, never after a failed read. The partner's real answer (HTTP status, partner `code`, `message`; masked, ≤ 300 chars) goes to `calling.lastError` and to the API response.                                                                                                                                                                                                                                                                                                         |
| D5  | "Read again" (`syncNow`), the daily job and the settings webhook on Pinnacle run `syncPartnerCalling`:<br>• check the key (`getUserDetails`) and the webhook (`getWebhook` URL matches ours);<br>• clear a stale `provider_unsupported`;<br>• keep the last written status;<br>• stamp `calling.syncedAt`;<br>• set `calling.settingsSource = 'partner_write'`.                                                                                                                                                                                                                                        |
| D6  | Existing locked rows are fixed **lazily** by D5:<br>• applies to `provider: 'pinnacle'`, Meta direct off, `unavailableReason: 'provider_unsupported'` set by the old read;<br>• they become `status: 'disabled'`, with `unavailableReason` from `callingUnavailableReason(channel)`;<br>• no migration.                                                                                                                                                                                                                                                                                                |
| D7  | Turning Meta direct **off** leaves calling `disabled`:<br>• `unavailableReason: null`, `lastError: null`;<br>• not `unavailable / provider_unsupported`.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D8  | "Test calling API" on Pinnacle runs real, read-only steps, with no call placed:<br>• `token`: `getUserDetails`;<br>• `webhook`: `getWebhook` URL equals `pinnacleWebhookUrl`;<br>• `send`: `terminate` on the WCF dummy call id `SEND_PROBE_CALL_ID`. A partner 4xx about the call id (not 401 / 404) = calls API reachable ✅; 401 = key ❌; 404 / HTML = path missing ❌;<br>• `settings`: info, "write-only at the partner — last set here <time>";<br>• `permission`: only with a customer number, `GET call_permissions`.<br>Each step returns `httpStatus`, partner `code` and masked `message`. |
| D9  | `getCallPermissions` on Pinnacle sends `user_wa_id` as digits (Graph form). If the partner answers a 4xx about the parameter, the client retries **once** with `+digits` and remembers the working form in a module constant / in-memory flag. Note it in the docs.                                                                                                                                                                                                                                                                                                                                    |
| D10 | New error code `WA_PARTNER_CALLING_FAILED`:<br>• 502, "Pinnacle refused the calling change: <message>";<br>• `details[0].message` = the masked partner message;<br>• used for a partner `status: failed` on settings writes and in the diagnose detail.                                                                                                                                                                                                                                                                                                                                                |
| D11 | `rejectCall` stays Graph-identical (not in the doc; `action: "reject"`). Documented as "assumed".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D12 | The UI never pushes Meta direct for a working Pinnacle number:<br>• the "Calling on karo (Meta direct)" button moves under "Optional: calls via Meta direct";<br>• the "turn on Meta direct" alert shows only when Pinnacle really refused calling (D4).                                                                                                                                                                                                                                                                                                                                               |

---

## WPC-T0: groundwork (no behaviour change)

1. `git status` in both repos: clean, on `main`, up to date with `origin/main`. If not clean, stop and report.
2. Read fully:
   - **backend:**
     - `src/core/meta/pinnacle.client.ts`, `fake-pinnacle.ts`, `pinnacle.client.test.ts`;
     - `src/modules/whatsapp/context.ts`, `meta-calling.service.ts`, `webhooks.service.ts` (l. 218–330), `pinnacle-webhooks.service.ts`, `partner-api.catalogue.ts`;
     - `src/modules/whatsapp-calling/{settings.service,readiness,diagnose.service,errors,calls.service (inbound gate ~l. 1620–1700),dial-guard,permissions.service,availability,calling-api.schema,json}.ts`;
     - `tests/calls-wa/{pinnacle-calls,meta-direct-calls,diagnose,catalogue}.test.ts`;
     - `docs/integrations/pinnacle.md`, ADR 0053, ADR 0054;
   - **frontend:**
     - `src/features/whatsapp/numbers/{MetaCallingSection.tsx,meta-calling-texts.ts,MetaCallingDialog.tsx,meta-calling.test.tsx}`;
     - `src/features/whatsapp-calling/{labels.ts,meta-error.ts}`;
     - `src/features/whatsapp-calling/settings/{CallingSection.tsx,CallingReadiness.tsx,readiness.ts,diagnose-labels.ts}`;
     - `settings.test.tsx`;
     - `src/features/admin/partner-api/*`.
3. Confirm the B1–B10 list of the plan §0.2 against the code; note any line that moved.
4. Start `docs/phases/WPC_SIGNOFF.md` with a task table (T0–T12, all ⏳), "Deviations" (empty), "Known failures before WPC" (`tts-cache` purge, `whatsapp-campaigns` recurrence — clock-dependent).

---

## Part A — Backend

### WPC-T1: Pinnacle client + fake

**`src/core/meta/pinnacle.client.ts`**

1. `getPhoneSettings`: reject with `providerUnsupported('read call settings')`. Comment: "Voice Wrapper doc: no GET settings; settings are write-only (WPC D2)". Graph numbers are untouched (`graph.client.ts` unchanged).
2. Route `updateCallingSettings` and `getCallPermissions` through the **`voice`** Graph client (today `relay`); call actions are already on `voice`. Same host today, split-ready.
3. `updateCallingSettings` on Pinnacle: the caller passes the full body (T2). The client sends what it gets; don't strip fields.
4. `getCallPermissions`: D9 retry (digits → `+digits` once on a partner 4xx whose message mentions `user_wa_id` / "param"). Keep the working form in a module-level `let` (reset helper exported for tests).
5. Export `PINNACLE_CALLING_OPS` (the list of calling methods) for the diagnose code and tests.

**`src/core/meta/fake-pinnacle.ts`**

1. `getPhoneSettings` → the same `providerUnsupported` rejection as the real client.
2. `updateCallingSettings` → record `{ op, phoneNumberId, body }` in `calls`; keep the fake calling state in Redis (status, icon, hours, callback) so call simulation still sees ENABLED / DISABLED; answer `{ success: true }`.
3. Knob for tests: `failNext('updateCallingSettings', partnerFailed('Voice not enabled'))` and a 404 variant (`partnerNotFound()` helper, Graph error type `error`, status 404).
4. `terminateCall` on `SEND_PROBE_CALL_ID` → a partner 400 "Invalid call id" (as the real API would), so the diagnose probe reads "reachable".
5. `pin_bad_` → 401 on every calling op; `pin_low_` → "Insufficient Balance" on `startCall` / `acceptCall` / `preAcceptCall` (unchanged).

**Tests: `src/core/meta/pinnacle.client.test.ts`** (extend)

- the path, method, `apikey` header and body for each of: `connect`, `pre_accept`, `accept` (with `biz_opaque_callback_data`), `reject`, `terminate`, `POST settings` (full body), `GET call_permissions` (`user_wa_id`);
- the D9 retry: first 400 about `user_wa_id`, then `+digits` → OK, and the second call goes straight to `+digits`;
- HTTP 200 `{ status: "failed", code: 100, message }` → partner error with the message;
- `getPhoneSettings` → `providerUnsupported`;
- the host is `PINNACLE_VOICE_BASE_URL ?? PINNACLE_BASE_URL` + `/v3`.

### WPC-T2: settings service (B1, B2, D2–D6)

**`src/modules/whatsapp-calling/settings.service.ts`**

1. **Model:** `calling.settingsSource: 'meta_read' | 'partner_write' | null` (additive, default `null`) in `whatsapp-channel.model.ts` + `WaCalling` type + `defaultCalling()` + `callingView` / JSON (`json.ts`) + `calling.schema.ts` (optional) + OpenAPI.
2. **`partnerBody(calling, patch)`** (D3): returns a `MetaCallingSettingsUpdate` with **all** fields:
   - `status`: patch.status ?? the stored status (`enabled` → `ENABLED`, otherwise `DISABLED`);
   - `callIconVisibility`;
   - `callHours`: stored or patched, with `status`, `timezoneId`, `weekly`, `holidays`;
   - `callbackPermissionStatus`;
   - `iconCountries` only if set.

   Unit-test it.

3. **`syncPartnerCalling(channel, { throwOnError })`** (D5, D6):
   - `getUserDetails(key)` → key ok, else `calling.lastError = 'Pinnacle refused the API key'` (the existing `PINNACLE_KEY_INVALID` flow stays for the number itself);
   - `getWebhook(key, phoneNumberId)` → URL equals `pinnacleWebhookUrl(env, channel._id)`, else `lastError = 'Pinnacle webhook is not ours — Reset webhook'`;
   - `unavailableReason = callingUnavailableReason(channel)` (never `provider_unsupported` from here);
   - status:
     - a stale `provider_unsupported` (or `unavailable` with no other reason) → `'disabled'`;
     - another reason present → `'unavailable'`;
     - otherwise keep the stored status;
   - save `syncedAt`, `settingsSource: 'partner_write'`, `lastError` (null when both checks passed);
   - `throwOnError` throws only for key / network errors (mapped), never "unsupported".
4. **`syncCalling`:** first line `if (callingViaOf(channel) === 'pinnacle') return syncPartnerCalling(channel, options);`. The Meta branch is unchanged (it sets `settingsSource: 'meta_read'`).
5. **`updateCalling` on Pinnacle:**
   - readiness and validation as today (T3 changes the blocking item);
   - `api.updateCallingSettings(token, phoneNumberId, partnerBody(calling, patch))` when any Meta field changed;
   - success → save the patch + `settingsSource: 'partner_write'`, `lastError: null`, `syncedAt: now`; **skip** the `syncCalling` read-back and `readBackMismatch`;
   - partner `status: failed` (`isMetaApiError`, partner type) → save `lastError` = masked message, throw `WA_PARTNER_CALLING_FAILED` with `details: [{ path: 'calling', message }]`; the row status is unchanged;
   - 404 / partner "unsupported" on the write → `markPartnerUnsupported(channel, message)` (now takes the real message) → throw `WA_PROVIDER_UNSUPPORTED` with the message in `details`;
   - `WA_PROVIDER_BALANCE_LOW` passes through (PN-T6).
6. **`markPartnerUnsupported(channel, message?)`:** `lastError` = `"Pinnacle refused calling on this number: <message>"` (masked) or the old text when no message.
7. **`onSettingsWebhook`** on Pinnacle: apply the calling fields carried by the relayed `account_settings_update` payload directly (status / icon / hours / callback / restrictions). If the payload has no calling block, run `syncPartnerCalling`. Check the parser in `src/core/meta/call-schemas.ts` / `schemas.ts` for the payload shape and reuse it.
8. **`syncAll`:** unchanged loop. Pinnacle rows go through `syncCalling` → `syncPartnerCalling` (no GET).
9. **`errors.ts`:** `isPartnerCallingUnsupported` unchanged, but called **only** from write / call-action catch blocks (grep all callers; the read path no longer reaches it).

**Tests: `tests/calls-wa/pinnacle-calling-settings.test.ts`** (new; reuse the helpers of `pinnacle-calls.test.ts`)

1. Enable on a Pinnacle number with Meta direct off:
   - `POST settings` with the full body (assert every field);
   - **no** `getPhoneSettings` call;
   - status `enabled`, `settingsSource: 'partner_write'`, audit `whatsapp.calling_settings_updated`.
2. Disable → full body with `DISABLED`; status `disabled`.
3. Call hours patch → the full body carries the hours, status unchanged.
4. Partner `failed` on the write → 502 `WA_PARTNER_CALLING_FAILED`, message in `details`, row status unchanged, `lastError` masked (a 10-digit number in the message shows as `…1234`).
5. Write 404 → 422 `WA_PROVIDER_UNSUPPORTED`, row `unavailable / provider_unsupported`, `lastError` has the message.
6. Read again (`syncNow`) on a stale `provider_unsupported` row → `disabled`, `unavailableReason: null`, `lastError: null`.
7. Read again with a wrong webhook URL → `lastError` "webhook is not ours", status unchanged.
8. Daily `syncAll` never sets `provider_unsupported` on a Pinnacle row and never calls `getPhoneSettings`.
9. A relayed `account_settings_update` with calling `DISABLED` → row `disabled`.
10. **Regression:** a Meta number and a Meta-direct managed number still read `GET settings` and compare the read-back (an existing test or a new one).

### WPC-T3: readiness (B3, D1)

**`src/modules/whatsapp-calling/readiness.ts`**

1. `READINESS_KEYS` += `'partner_calling'` (managed numbers only).
2. `BLOCKING_KEYS`: replace `'meta_direct'` with `'partner_calling'`.
3. Items for a managed number:
   - Meta direct **off**:
     - `partner_calling`: ok = `Boolean(channel.pinnacle?.keyCheckedAt) && channel.status !== 'needs_reconnect' && Boolean(channel.pinnacle?.webhookSetAt) && calling.unavailableReason !== 'provider_unsupported'`;
     - detail `"Calls via Pinnacle (partner API)"`, or `"Pinnacle refused calling: <lastError>"`;
     - fix `null`, or `"Ask Pinnacle to enable WhatsApp Voice for this number (their panel → Admin → Whatsapp Voice Requests), then Read again."`;
   - Meta direct **on**: `partner_calling` is not shown (calls go to Meta); `meta_direct` keeps today's item. It becomes non-blocking, but `direct === 'error'` still blocks via the existing `meta_status` / `app_permission` items (check that a broken Meta direct still can't be enabled; add a test);
   - `meta_direct` when off: `ok: null`, detail `"Optional: calls via Meta direct (not needed)"`, fix `null`.
4. `calls_webhook` / `app_permission` items for Pinnacle stay as today (partner webhook set / key valid).

**Tests** (extend `pinnacle-calls.test.ts` "readiness" or new file):

- a Pinnacle number with key + webhook + media → `ready: true`, no blocking item;
- the same with `provider_unsupported` → blocked by `partner_calling` with the fix text;
- a Meta-direct `error` number → still not ready;
- a plain Meta number → no `partner_calling` / `meta_direct` items.

### WPC-T4: call paths on Pinnacle (B4)

No behaviour change is expected beyond T2 / T3. Prove it with tests.

1. Re-read:
   - the inbound gate (`calls.service.ts` ~l. 1640);
   - `dial-guard.ts`;
   - `permissions.service.ts` (`calling.status` checks l. ~256; request flow l. ~333–470);
   - `scheduled.service.ts`;
   - `bulk-permissions.ts`.

   Every API call must go through `callingClientFor` / `callingApiOf`. Grep for any direct `ctx.meta.` in `modules/whatsapp-calling` (should be none besides meta-direct code).

2. Meta call error rows (WCF `recordMetaCallError`) on a Pinnacle failure: `via: 'pinnacle'`, the partner message masked.
3. **Tests** (extend `tests/calls-wa/pinnacle-calls.test.ts`; the number is enabled by T2's flow, **not** by setting the row by hand):
   1. Inbound team call:
      - relayed `calls` connect webhook → ring;
      - accept → `pre_accept` then `accept` to the partner, with our SDP;
      - terminate.
   2. Inbound AI call end-to-end (already exists — make sure it now starts from a row enabled via T2).
   3. Outbound:
      - no permission → the permission request goes out as interactive `call_permission_request` through the partner `sendMessage` (inside the 24 h window), or as the approved template (outside it);
      - permission granted (relayed webhook) → `connect` to the partner;
      - relayed connect answer → media starts.
   4. `GET call_permissions` through the partner (D9 form).
   5. Partner `failed` on `accept` → the call ends with the partner reason, an error row is stored (`via: 'pinnacle'`), the popup text is the partner message.
   6. "Insufficient Balance" on `connect` → the PN-T6 behaviour (failed, superadmin bell once).
   7. A Pinnacle number **disabled** → inbound refused with `calling_restricted` (unchanged guard), outbound blocked.

### WPC-T5: Meta direct off (B5, D7)

1. `src/modules/whatsapp/meta-calling.service.ts` (disable, ~l. 426–435):
   - set `'calling.status': 'disabled'`, `'calling.unavailableReason': null`, `'calling.lastError': null`, `'calling.settingsSource': 'partner_write'`;
   - keep everything else (unsubscribe, audit `whatsapp.meta_calling_disabled`, token removed).
2. Test (in `tests/calls-wa/meta-direct-calls.test.ts`):
   - after off → `disabled`, `via` = `pinnacle`, readiness has no blocking `meta_direct`;
   - turning calling on → the partner `POST settings`.

### WPC-T6: Test calling API on Pinnacle (B6, D8)

1. `src/modules/whatsapp-calling/diagnose.service.ts`: replace the `api.provider === 'pinnacle'` block (~l. 81–91) with real steps (D8). Reuse `run(...)` so errors are recorded and masked.

   | Step key     | Call                                                                | ok when                                               | detail                                                                  |
   | ------------ | ------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
   | `token`      | `getUserDetails(key)`                                               | answered                                              | "Pinnacle API key valid" / partner message                              |
   | `phone`      | (skip on Pinnacle — `ok: null`)                                     | —                                                     | "Number facts come from the partner sync"                               |
   | `settings`   | none                                                                | `ok: null` (info)                                     | "Write-only at Pinnacle — last set here <time / never>"                 |
   | `webhook`    | `getWebhook(key, phoneNumberId)`                                    | URL equals ours                                       | "Pinnacle sends call events to us" / "Points elsewhere — Reset webhook" |
   | `send`       | `terminateCall(key, phoneNumberId, SEND_PROBE_CALL_ID)`             | a partner 4xx about the call id (not 401 / 404 / 5xx) | "Pinnacle calls API reachable" / status + message                       |
   | `permission` | `getCallPermissions(key, phoneNumberId, waId)` (only with a number) | answered                                              | the permission status                                                   |

   Each step has `metaCode` = the partner `code` (or HTTP status) and `httpStatus` (new optional field).

2. `calling-api.schema.ts`: step gets optional `httpStatus: number | null`; `ok` allows `null` (check the frontend handles it; T9). Regenerate OpenAPI.
3. Rate limit and audit (`whatsapp.calling_diagnosed`) unchanged.
4. Tests (`tests/calls-wa/diagnose.test.ts`, extend):
   - fake Pinnacle all ✅ (send reachable via the dummy id);
   - `pin_bad_` → token ❌ 401;
   - `failNext('terminateCall', partnerNotFound())` → send ❌ 404 with the message;
   - webhook pointing elsewhere → ❌;
   - with a customer number → permission ✅;
   - no secret / full phone in the response.

### WPC-T7: errors, catalogue, docs (B7, B10)

1. `src/shared/errors/error-codes.ts`: `WA_PARTNER_CALLING_FAILED: { status: 502, message: 'Pinnacle refused the calling change.' }` (next to the PN codes). `docs/conventions/error-codes.md` row. `tests/calls-wa/catalogue.test.ts` count 151 → 152 (comment `WPC: 1;`).
2. `src/modules/whatsapp/partner-api.catalogue.ts`, group "Calling":
   - entries for `calls.connect`, `calls.pre_accept`, `calls.accept`, `calls.reject` ("assumed, not in the doc"), `calls.terminate`, `settings.enable`, `settings.disable` (POST), and `call_permissions` (GET);
   - doc §-references, example bodies from the doc with our ids filled in and `$PINNACLE_KEY`;
   - `tryIt: false` on all (they change state or need a live call id / customer number);
   - remove "The partner doesn't carry WhatsApp calling" notes;
   - update the catalogue test (count, no "unsupported" text in the calling group, no real ids or keys).
3. `docs/integrations/pinnacle.md`:
   - new section **"Calls via Pinnacle (WPC)"**: the endpoint table, write-only settings and what "Read again" means, the full-body rule, the Test calling API steps, error texts and fixes, D9, D11;
   - "Open with Pinnacle" items 1–3 marked answered (host = message host; `calls` webhooks relayed — "calls: 8" seen 1 Dec 2026; SDP passthrough per the doc);
   - the line "Pinnacle carries no calling" (Meta-direct section intro) rewritten: Meta direct is **optional**;
   - the troubleshooting row for `provider_unsupported` updated (real message shown).
4. ADR `docs/adr/0055-calls-via-pinnacle.md` (status Accepted, 3 Dec 2026):
   - context (Voice Wrapper doc, no GET settings, Meta code 10 on Meta direct);
   - decision (D1–D5);
   - consequences (row is the truth; Pinnacle's panel hours may be overwritten by our full-body writes);
   - "Supersedes the 'partner can't call' assumption of ADR 0053".

   Add it to `docs/adr/README.md`.

5. `docs/ops/incidents.md`: row "Managed number calls fail (via Pinnacle)":
   - **first checks:** Number details → Calling → Test calling API steps; Pinnacle panel → Admin → Whatsapp Voice Requests status; partner balance;
   - **fix:** Reset webhook / ask Pinnacle to enable Voice / top up;
   - **verify:** Test calling API all ✅.
6. `CHANGELOG.md` (backend) under Unreleased → Fixed: "**Calls on managed numbers through Pinnacle (WPC)** — 2026-12-03 …" (what changed, no env change, no migration).
7. `npm run gen:openapi && npm run gen:postman && npm run docs:audit` (0 problems). If guides change, `npm run gen:guides`.

---

## Part B — Frontend

### WPC-T8: number details texts (B9, D12)

1. `npm run gen:api` first.
2. `src/features/whatsapp/numbers/meta-calling-texts.ts` + `MetaCallingSection.tsx`, managed number with Meta direct **off**:
   - chip **"Calls via Pinnacle"** (was "Calls off (partner)");
   - text "Calls run through Pinnacle with this number's API key. Meta direct is optional." (Hinglish variant if the file keeps Hinglish: "Calls Pinnacle API key se chalengi. Meta direct optional hai.");
   - the **"Calling on karo (Meta direct)"** button moves into a collapsed "Optional: calls via Meta direct" block (still works);
   - Meta direct **on** / **error**: unchanged.
3. Number card chips (`labels.ts` / numbers list): "Calls off (partner)" → "Calls via Pinnacle" when Meta direct is off.
4. `meta-calling.test.tsx`: new texts, the button inside the optional block, Meta-direct on/error unchanged.

### WPC-T9: calling card, readiness, diagnose (B9)

1. `src/features/whatsapp-calling/labels.ts`:
   - `provider_unsupported` → "Pinnacle refused calling on this number" + `lastError` when present + "Ask Pinnacle to enable WhatsApp Voice, then Read again.";
   - remove "turn on Meta direct" from it. The Meta-direct suggestion appears only in the optional block.
2. `settings/CallingSection.tsx` for a managed number with `settingsSource === 'partner_write'`:
   - "Read from WhatsApp <time>" → "Set from here <time> — Pinnacle can't report call settings";
   - **Turn calling on** enabled when readiness allows;
   - errors: `WA_PARTNER_CALLING_FAILED` / `WA_PROVIDER_UNSUPPORTED` show `details[0].message` (Pinnacle's text).
3. `settings/readiness.ts` + `CallingReadiness.tsx`:
   - labels for `partner_calling` ("Calls via Pinnacle");
   - `meta_direct` shown as info (grey) when `ok === null`.
4. `settings/diagnose-labels.ts` + the Test calling API dialog:
   - Pinnacle step texts;
   - `ok: null` = info (grey);
   - show `httpStatus` and the partner message;
   - the Meta code-10 hint only for `via !== 'pinnacle'`.
5. `src/features/whatsapp-calling/meta-error.ts`: partner errors (`via: 'pinnacle'`) show the partner message, not Meta's code-10 hint.
6. Admin Partner API panel (`features/admin/partner-api/*`): the Calling group renders the new entries (no Try it; curl copy works).
7. Tests:
   - `settings.test.tsx`: enable on Pinnacle; partner failed message; the "Set from here" text;
   - readiness labels;
   - diagnose dialog with Pinnacle steps (✅ / ❌ / info);
   - meta-error partner text;
   - `partner-api.test.tsx` calling group.
8. `CHANGELOG.md` (frontend): "**Calls via Pinnacle (WPC)** — 2026-12-03 …".

---

## Part C — Checks, ship, sign-off

### WPC-T10: checks (both repos, once)

1. **Backend:**
   - `npx prettier --check src tests docs` (generated `docs/api/_audit.md` is formatted by lint-staged), `npx eslint src tests --max-warnings=0`, `npx tsc --noEmit -p .`;
   - `npm run openapi:check` after committing the generated files;
   - `npm run docs:audit` (0 problems);
   - the new / changed test files first;
   - then the **full suite** in groups of 8 (`--maxWorkers=4`), run in the background with a summary file in the scratchpad. Rerun failed groups alone. Report only real failures + the 2 known clock tests.
2. **Frontend:** `npm run gen:api`, `npx eslint <changed> --max-warnings=0`, `npx tsc -b`, the full suite `--maxWorkers=4` (rerun timeouts alone).
3. **Secret grep** on both diffs: `mongodb+srv`, `sk-proj`, `sk-[A-Za-z0-9]{20,}`, `Bearer [A-Za-z0-9._-]{30,}`, `pin_[A-Za-z0-9]{16,}`, `apikey: [A-Za-z0-9]{20,}`, `META_APP_SECRET=.`. Nothing.
4. `git diff --stat` reviewed: no scratchpad files, no `.env`, no Downloads files (the Pinnacle doc stays out of the repo).

### WPC-T11: ship

1. **Commits:**
   - backend: `fix(whatsapp-calling): run managed number calls through pinnacle [WPC]` (code + tests + generated files), then `docs(wpc): calls via pinnacle runbook, adr and sign-off [WPC]`;
   - frontend: `fix(whatsapp-calling): calls via pinnacle texts, enable flow and checks [WPC]`.
2. `git push origin main` in both repos.
3. `scripts/sync-client-repo.sh main main --dry-run`; if clean, the real run. Note the tag `release-YYYYMMDD-<sha>`.
4. Message for the client team:
   - pull + rebuild + `db:sync-indexes` (deploy step as usual);
   - **`PINNACLE_VOICE_BASE_URL` must be unset or `https://partnersv1.pinbot.ai`** — never the test load balancer;
   - no other env change, no migration.

### WPC-T12: sign-off + live check

1. `docs/phases/WPC_SIGNOFF.md`: each task ✅ / skipped with a reason; deviations; test results (counts, known failures); the secret grep result; release tag.
2. The live-check table (owner present, after deploy). Leave the Result column empty:

   | #   | Step                                                                   | Expected                                                                 | Result |
   | --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------ |
   | 1   | Pinnacle panel → Admin → Whatsapp Voice Requests                       | 918779721034 **Complete**                                                |        |
   | 2   | NotifyNow → WhatsApp → Cell → Details → Calling → **Read again**       | no "partner doesn't support"; status Disabled; chip "Calls via Pinnacle" |        |
   | 3   | Superadmin → WhatsApp billing → Calling rates → import Meta's INR card | readiness "Calling prices" ✅                                            |        |
   | 4   | **Turn calling on**                                                    | "Calling enabled" (Pinnacle `success: true`)                             |        |
   | 5   | **Test calling API** (customer +91 96641 14023)                        | key ✅, webhook ✅, calls API reachable ✅, permission status shown      |        |
   | 6   | Incoming route **team** → call from another phone → **Accept**         | connects, two-way audio                                                  |        |
   | 7   | Incoming route **AI** → call                                           | the AI answers and talks                                                 |        |
   | 8   | Outgoing: contact → Call → permission request → customer allows → Call | rings, connects, audio                                                   |        |
   | 9   | Call record + wallet                                                   | duration, cost, ledger line                                              |        |
   | 10  | Any failure                                                            | popup / Test calling API shows **Pinnacle's** message → screenshot       |        |

3. If a live step shows a body / param mismatch (e.g. D9 `user_wa_id`, settings body fields), fix it in a follow-up commit `fix(whatsapp-calling): … [WPC]` with a test, then push and release again.

---

## Out of scope (don't touch)

- The "Business profile: Meta returned an error" on the number: a separate fix after WPC. Note it in the sign-off.
- Meta direct internals (App Review / Multi-Partner Solution): unchanged.
- Pinnacle panel "Business hours / Configuration": not read by us. Our full-body writes (D3) may overwrite their panel hours; tell the owner in the sign-off.
- Recorded voice / IVR (Cell24x7): unrelated.

## Done means

- B1–B10 of the plan fixed. A Pinnacle number with Meta direct off can be turned on from our panel, answers incoming calls (team + AI) and places outgoing calls through Pinnacle **in tests**, with no `GET settings` call.
- Pinnacle's real errors are visible in the panel and in Test calling API.
- Meta and Meta-direct numbers behave exactly as before (regression tests green).
- No env change, no migration, no secret in the diff.
- Tests green except the 2 known clock tests. Both mains pushed, client repo released, `WPC_SIGNOFF.md` written, live-check table ready for the owner.
