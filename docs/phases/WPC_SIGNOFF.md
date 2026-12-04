# WhatsApp calls on managed numbers through Pinnacle (WPC) — sign-off

Prompt: [`docs/prompts/WA_PINNACLE_CALLING_PROMPT.md`](../prompts/WA_PINNACLE_CALLING_PROMPT.md) · Plan: [`docs/plans/WA_PINNACLE_CALLING_PLAN.md`](../plans/WA_PINNACLE_CALLING_PLAN.md) · ADR: [0055](../adr/0055-calls-via-pinnacle.md).
3 Dec 2026. **Implemented and verified locally on `main` (both repos); live check not run yet** (needs the owner and a real call — table below).

No env change (`PINNACLE_VOICE_BASE_URL` stays unset = the message host `https://partnersv1.pinbot.ai`). No migration (old "partner doesn't support" marks clear on the next Read again / daily sync). No secret in the diff.

## Tasks

| Task | Result | Notes                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T0   | ✅     | Both repos clean on `main`; B1–B10 of the plan confirmed against the code.                                                                                                                                                                                                                                                                                    |
| T1   | ✅     | Pinnacle client: settings read rejected (`providerUnsupported`, no request); settings write and `call_permissions` on the voice client; `user_wa_id` retry once with `+digits` (learned form kept); `PINNACLE_CALLING_OPS`. Fake Pinnacle: no settings read, `settingsWrites` recorded, `partnerFailed` / `partnerNotFound` helpers. 5 new client tests.      |
| T2   | ✅     | `calling.settingsSource`; `partnerBody` (whole `calling` object); `syncPartnerCalling` (key + webhook, clears stale mark) for Read again / daily job / settings webhook without a calling block; writes without read-back; `WA_PARTNER_CALLING_FAILED` and 404 → "Pinnacle refused calling: <its words>"; relayed `account_settings_update` applied directly. |
| T3   | ✅     | Readiness `partner_calling` (blocking) for managed numbers with Meta direct off; `meta_direct` informational (`ok: null`); a broken Meta direct still shows and still can't be turned on.                                                                                                                                                                     |
| T4   | ✅     | Call paths unchanged and proven over Pinnacle from a number turned on through the panel: incoming AI (pre_accept / accept), outgoing (connect), accept refused (call fails, error row `via: pinnacle` with its words), calling off (our guard rejects through Pinnacle). Partner messages in error rows / call records are masked.                            |
| T5   | ✅     | Meta direct off → calling `disabled` (not `unavailable / provider_unsupported`).                                                                                                                                                                                                                                                                              |
| T6   | ✅     | Test calling API on Pinnacle: key, phone (info), settings (info, "last set here"), webhook, calls API (terminate of a non-existent call id), permission; `httpStatus` per step; audit counts only real failures.                                                                                                                                              |
| T7   | ✅     | Error code (152 codes), partner API catalogue Calling group (8 endpoints, no Try it), `pinnacle.md` "Calls via Pinnacle" + Meta direct optional + open questions 1–3 answered, ADR 0055 (+ index rows 0053–0055), incident row, data-model row, CHANGELOG, OpenAPI / Postman regenerated, docs:audit 0 problems.                                              |
| T8   | ✅     | Number details: chip "Calls via Pinnacle", Pinnacle text, Meta direct folded under "Optional: calls via Meta direct"; off-dialog / snackbar texts.                                                                                                                                                                                                            |
| T9   | ✅     | Calling card "Set from here — Pinnacle can't report call settings"; partner errors with Pinnacle's words; readiness labels; diagnose labels for Pinnacle with info steps and HTTP status; call popup / call details say "Pinnacle" for partner errors (no Meta App Review hint).                                                                              |
| T10  | ✅     | See Checks.                                                                                                                                                                                                                                                                                                                                                   |
| T11  | ✅     | Commits, push and client release — see Release.                                                                                                                                                                                                                                                                                                               |
| T12  | ✅     | This file; live table ready.                                                                                                                                                                                                                                                                                                                                  |

## Deviations

1. **Test file layout:** the settings / readiness / call-path tests of T2–T4 live in `tests/calls-wa/pinnacle-calls.test.ts` (a `WPC` describe reusing its world); the Pinnacle diagnose tests in a new `tests/calls-wa/pinnacle-diagnose.test.ts`; frontend tests in a new `src/features/whatsapp-calling/pinnacle-calling.test.tsx`.
2. **Accept failure test** fails `accept`, not `pre_accept`: a failed `pre_accept` is tolerated by design (ADR 0054), a failed `accept` ends the call.
3. **Read again clears a write-404 mark too** (D4 vs D5): the owner can retry after Pinnacle enables Voice; a new refusal marks it again.
4. **Permission request routing** is not re-tested here: it is a normal message through the relayed `sendMessage` (covered by the PN inbox tests); the permission read (`call_permissions`) is tested via Test calling API.
5. `call.ended` realtime payloads carry the error `type` (additive) so the UI can tell Pinnacle's answers from Meta's.

## Checks

- **Backend:** prettier ✅, eslint `--max-warnings=0` ✅, `tsc` ✅, `openapi:check` ✅ after commit, `docs:audit` 86 operations, 0 problems.
- **Backend suite** (426 files incl. `src/**/*.test.ts`, groups of 8, `--maxWorkers=4`): 4,297 passed, 3 failed →
  - fixed in this work: `tests/calls-wa/readiness.test.ts` (the key list now leaves out the managed-only `partner_calling` too); passes alone;
  - known before WPC, clock-dependent, untouched: `tts-cache` 30-day purge, `whatsapp-campaigns` recurrence.
  - The new / changed WPC files ran twice: `pinnacle-calls` 18/18 (stable), `pinnacle-diagnose` 4/4, `pinnacle.client` 39/39, `meta-calling` / `meta-direct-calls` / `settings` / `catalogue` / `partner-api` 48/48.
- **Frontend:** `gen:api`, eslint ✅, `tsc -b` ✅, full suite 171 files / 1,666 tests ✅.
- **Secret grep** on both diffs: only the prompt's own checklist text.

## Release

- Backend `main`: `44aa715` (code + tests), `d88286c` (docs). Frontend `main`: `3a7df2a`.
- Client repo (Cell24x7/cell-ai-voicebot, `cell-ai-voicebot-phase13`): commit `62d7ecc`, tag **`release-20261203-d88286c`** (dry run first, no force push).
- Client team: pull + rebuild + the usual deploy steps. **`PINNACLE_VOICE_BASE_URL` must be unset or `https://partnersv1.pinbot.ai`** (never the document's test load balancer). No other env change, no migration.

## Live follow-up 1 (3 Dec 2026)

Turning calling on answered "Meta returned an error." The panel hid Meta's words. Fixes:

- the settings write leaves out call hours that are off with no time slot (Pinnacle's doc always shows weekly hours; Meta refuses an empty list);
- Meta's error relayed by Pinnacle is stored on the number (`calling.lastError`) and the calling card shows Meta's code + message;
- Read again also refreshes the readiness checklist.

## Live follow-up 2 (3 Dec 2026) — call events from Meta (WCE)

Calling ON over Pinnacle worked (`success: true`, readiness all ✅, Test calling API ✅, customer permission permanent). An incoming call then rang the phone but no card appeared: **Pinnacle doesn't relay `calls` webhooks** (Webhook health: `messages` and `account_settings_update` only). The 1 Dec call events had come from Meta directly while Meta direct was on; turning Meta direct off unsubscribed our app.

Fix: `metaCalling.mode = 'events'` — Number details → **Call events Meta se lo**: our app subscribes to the WABA with `calls`, Meta's call events are kept, every call action / setting / permission stays on Pinnacle. Tests: 4 service tests (`tests/whatsapp/meta-calling.test.ts`), 3 call-path tests (`tests/calls-wa/meta-direct-calls.test.ts`), 3 frontend tests.

Live: Number details → Calls on this number → **Call events Meta se lo** → same WABA / number (or a System User token) → all 4 steps ✅ → call the number → card → Accept.

Live result: the card appeared (events from Meta ✅); **Accept** failed — Pinnacle: "Field 'to' is required when action is connect/pre_accept/accept". Fix: `pre_accept` / `accept` to Pinnacle carry the caller's `to` (doc §2.6–2.7 samples have it); Graph unchanged. Tests: Pinnacle client (body has `to`, Graph has none), fake Pinnacle refuses without `to`.

Live result 2 (4 Dec): `to` accepted by Pinnacle; Meta answered **138008 "Provided SDP is invalid"** on `calls.accept` — our first answer ever validated by real Meta (earlier calls stopped at Meta 10). Cause: `forMeta` wrote `a=setup:active` right after the `m=` line, before `c=IN IP4 …` (RFC 8866 order: `m=`, `i=`, `c=`, `b=`, `k=`, then `a=`). Fix: setup after the `c=` / `b=` lines, `a=ice-options:trickle` dropped; `sdpOrderProblem` and the fake Meta refuse an out-of-order SDP with 138008. Tests: real werift answer / offer through `forMeta` (`tests/calls-wa/meta-sdp.test.ts`; fails on the old code). Panel: 138007 / 138008 say "Call audio (SDP) ka format Meta ne mana kiya" instead of "calling rok rakhi hai".

Live result 3 (4 Dec): incoming team call ✅ two-way audio. Outgoing rang and was answered (`completed`), but no audio either way. Cause: Meta's `connect` webhook (the SDP answer) is sent right after the connect request and arrived before Pinnacle's reply gave us the call id, so it was dropped as "no owner". Fix: business-initiated events with no owner are kept for 2 min and replayed once the call id is known (`early_events` in the timeline); `answer_failed` when Meta's answer can't be applied. Test with a late Pinnacle reply (`setConnectLatency`) fails on the old code.

## Live check (owner present, after the client deploys)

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

If a live step shows a body / parameter mismatch (settings fields, `user_wa_id`), fix it in a follow-up `fix(whatsapp-calling): … [WPC]` with a test, push and release again.

## Not in this work

- "Business profile: Meta returned an error" on the number (profile read over the relay) — separate fix.
- Meta direct internals (App Review / Multi-Partner Solution) — unchanged, optional.
- Our full-body settings writes overwrite call hours set in Pinnacle's own panel — set hours in NotifyNow.
