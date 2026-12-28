# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **Platform team (Accounts-only staff) and "Created by" on accounts** — 2026-12-25
  - Superadmin → Platform team: add a member with name, e-mail and password (they sign in at once, no e-mail is sent), rename, disable / enable (their sessions end at once), set a new password, remove (soft delete; the e-mail can be added again). Superadmins are listed but never changed here (still `npm run superadmin:create`). `GET` / `POST /admin/platform-team`, `PATCH` / `DELETE /admin/platform-team/{id}`, `POST /admin/platform-team/{id}/password`; superadmin only, changes need a fresh two-step code when that is enforced. Audit `platform.team_member_added|updated|password_reset|removed`.
  - A member (`platformRole: 'staff'`, tenant role `viewer` in the platform account) gets Admin → Accounts only: list accounts, add an account, open one (without its audit trail) and log in as its owner in `view` / `act` mode. Full access, suspend / enable, owner password, limits, wallet, rates, WhatsApp / billing / signup / Joint Solution settings, System, Phone numbers and the platform team stay superadmin-only (403). Session `user.platformRole` can now be `staff`; staff get `platform.accounts.read` and `platform.impersonate` only.
  - Admin → Accounts shows **Created by**: `self` (signed up — the owner's e-mail), `superadmin` / `staff` (the e-mail of the platform person who added it), `reseller` (the reseller user who added the customer). New `accounts.createdBy` (the e-mail is copied at creation, so it stays after that person is removed). Migration `0035-account-created-by` fills existing accounts from their audit trail; accounts with no trace show "—".

- **Pinnacle Joint Solution credit line for new Meta-direct numbers** — 2026-12-23
  - Superadmin → WhatsApp: turn it on, store Pinnacle's console API key (sealed; only the last 4 characters are ever shown), the share currency, the share delay (default 4 minutes) and how often Meta's bill is fetched (default every 6 hours). `GET` / `PUT /admin/whatsapp/joint-solution`. No env variable.
  - A new Meta-direct number where the platform pays Meta, connected while it is on, is relayed to Pinnacle (`client-embedded-detail-receiver`) at the billing step and waits (`credit_line_pending`, "This takes about 5 minutes"). A job (`whatsapp.joint_share`, every 2 minutes, one run at a time) shares Pinnacle's credit line (`join-solutions-share-creditline-api`) after the delay, then setup continues (registration) and the number connects. 5 failed attempts → failed + a superadmin bell; Retry setup and the daily health pass never restart a failed share (only Share now does); a rejected console key stops the job and rings once. Owners see "WhatsApp billing for this number couldn't be activated. Support has been told." — never Pinnacle's name or words (those are for superadmins).
  - Per number (superadmin): Share now, Pause billing (sends and business-initiated calls refused with `WA_CREDIT_LINE_INACTIVE`; Pinnacle has no revoke API, so the line stays at Meta), Resume billing. A joint number stays joint and platform-paid even if the account switches to "customer pays Meta"; admin confirm is refused for it (use Share now).
  - Meta's bill (`pricing_analytics` with the PHONE dimension, paid `REGULAR` points only) of the closed UTC days since the day after the share is attributed to accounts by number and compared by volume with the messages NotifyNow sent (by send time — new `sentAt`, set when Meta accepts the message — held, captured or late-charged). The last 4 closed days are re-checked each run (one day before them is used for netting only), and the comparison is netted over that whole window per category, so a message queued before midnight and counted by Meta the next day is never charged as "outside". Paid messages beyond ours (sent outside NotifyNow) are charged to the wallet at Meta's per-message cost × (1 + markup), or the account's fixed price (`billing.whatsapp_joint_usage`). When Meta lowers a day's bill the difference is credited back ("WhatsApp Meta bill correction"). A number counts for the account that held it on that day, so a number moving to another account never refunds the earlier account's days; a day with volume no single account holds, non-INR WABAs and unreadable costs are skipped and support is told. The wallet usage chart, reseller spend, analytics spend and the WhatsApp margin report net these corrections. Share / usage locks hold a random token and are released only by their holder. Report: `GET /admin/whatsapp/joint-usage`.
  - Numbers already onboarded keep working exactly as before: migration `0034-joint-credit-line` stamps every existing non-Pinnacle number `platform_meta` — platform- and customer-paid alike — so none of them can take the joint path, even after a later payer switch (BSP attach / admin confirm stay theirs); managed (Pinnacle) numbers and everything while the setting is off are unchanged.

- **Superadmin: delete or edit any WhatsApp number** — 2026-12-08
  - `DELETE /admin/whatsapp/channels/{id}`: any status. An active number is disconnected first (same as Disconnect: never deregistered at Meta, no owner email), then it leaves every list (the account's and the superadmin's). The record stays (`deletedAt`) so chats, calls, campaigns and reports keep their history; connecting the same number again brings it back. Audit `whatsapp.channel_deleted` on the account and the platform account.
  - `PATCH /admin/whatsapp/channels/{id} { label }` (the name in this app) and `GET` / `PATCH /admin/whatsapp/channels/{id}/profile` (business profile: about, description, address, email, websites, category — Meta / Pinnacle). Never while impersonating.
  - Owners / admins can no longer delete a number (the 4 Dec `DELETE /whatsapp/channels/{id}` is removed); they still disconnect and rename.

### Fixed

- **Managed number business profile / photo: "Route GET:/v3/business/…/whatsapp_business_profile not found"** — 2026-12-28
  - Pinnacle answers its documented profile route with "Route … not found", so a managed number's business profile could not be read, updated or given a photo.
  - A managed number with our Meta app's token saved (Meta calling, calls or events mode, with `whatsapp_business_management`) now reads and writes its profile and uploads the photo over Meta Graph with that token. Messages, templates, calls and billing stay on Pinnacle. Without that token the profile still goes to Pinnacle (connect Meta calling on the number to fix it).
  - A refused Meta token shows Meta's words and never marks the number "needs reconnect" (its Pinnacle key is fine).

- **Add managed number: "Unexpected Meta response (user.details)"** — 2026-12-19
  - One number without its ids (or any other small difference) in Pinnacle's `getuserdetails` answer refused the whole key check. Rows without ids, a single row and a bare list are read now.
  - When the answer still can't be read, or has rows without ids, the number and its WABA read with the same key decide — when adding a number, replacing its key and in the health check. (The first version used the WABA's number list, which Pinnacle may close to a managed key.)
  - Pinnacle's "Authentication failed" counts as a rejected key (`PINNACLE_KEY_INVALID`, "The partner rejected this API key.") instead of a generic partner error.
  - "Unexpected Meta response" errors name the fields and types that didn't fit (never their values).

- **Business profile of a managed number: "Meta returned an error"** — 2026-12-08
  - The profile answer had to be exactly `{ data: [profile] }`; a partner relaying `{ data: profile }` or the bare profile was refused as an unexpected answer. All three shapes are read now (an empty `data` is "no profile yet").
  - Profile read / save / photo errors carry Meta's or Pinnacle's own words (`META_API_ERROR` / `WA_PROVIDER_ERROR` details) instead of "code N".

- **Outgoing WhatsApp call on a managed number: no audio either way (WCE live)** — 2026-12-04
  - Meta sends `connect` (the SDP answer) right after the connect request. With call events from Meta and the request through Pinnacle, that webhook arrived before Pinnacle's reply gave us the call id. It found no owner and was dropped, so the call was answered with no media.
  - Business-initiated events with no owner are kept for 2 minutes (`call:wa:early:{waCallId}`) and replayed once the outgoing call knows its id. Timeline: `early_events`; a Meta answer that can't be applied shows as `answer_failed` (with the SDP shape).
  - Test: the fake Pinnacle can answer `connect` late (`setConnectLatency`); the test fails on the old code.

- **Meta 138008 "Provided SDP is invalid" on accept / connect** — 2026-12-04
  - `forMeta` put `a=setup` before the media section's `c=` line (RFC 8866: `c=` comes before every `a=`); Meta's parser refused the answer. The setup line now follows `c=` / `b=`, and `a=ice-options:trickle` is dropped (non-trickle profile). Offers for outgoing calls had the same problem.
  - `sdpOrderProblem(sdp)`; the fake Meta refuses an out-of-order SDP with 138008 on connect / pre_accept / accept, like the real one.

- **Accept of an incoming call over Pinnacle (WCE follow-up)** — 2026-12-03
  - Pinnacle refused `accept` with "Field 'to' is required when action is connect/pre_accept/accept".
  - `pre_accept` / `accept` on Pinnacle's Voice Wrapper now carry the caller's `to` (WhatsApp id, else BSUID); Meta's Graph requests are unchanged. The fake Pinnacle refuses them without `to`, like the real one.

- **Incoming WhatsApp calls on a managed number: call events from Meta (WCE)** — 2026-12-03
  - Pinnacle doesn't relay `calls` webhooks: an incoming call rang the phone but no card appeared.
  - New `metaCalling.mode: events` (`POST /whatsapp/channels/{id}/meta-calling` `{ …, mode: "events" }`): our Meta app receives the number's call events; every call action, the call settings and call permissions stay on Pinnacle's API.
  - Calling at WhatsApp is never turned on / off by this mode; a broken event feed doesn't make calling unavailable; Check / Fix and "off" work as for Meta direct.
  - Readiness: "Call events come from Meta direct — call actions via Pinnacle".

### Added

- **WhatsApp templates by API key (TPL)** — 2026-11-26
  - New scope `templates:write`.
  - `POST /whatsapp/templates` (create + submit, or a draft with `submit: false`), `GET/PATCH/DELETE /whatsapp/templates/{id}`, `/{id}/submit`, `/{id}/media`, `/{id}/variables`. Sync and the call-permission template stay dashboard-only.
  - A key's template keeps `createdByApiKeyId` (audit actor `api_key`).
  - The rate limit is per key; optional `Idempotency-Key`.
  - A submit Meta refuses after the save answers `201 DRAFT` + `submitError`.
  - A `templates:write` key may list any `status`.
  - New webhook event `template.status_changed`, a guide "WhatsApp templates by API", public docs with examples, and template error codes in the public error table.
- **Pinnacle partner API reference for superadmins (PIN)** — 2026-11-26
  - Where: Admin → account → managed number → **Partner API**; Settings → API keys in a superadmin full-access login-as.
  - Content: base / voice URL, `apikey` header, ids, our callback, the error format, and every endpoint with examples and curl (calling marked unsupported).
  - **Reveal key:** the superadmin's own password + code, 60 s, 5 / h, `no-store`, audit `whatsapp.managed_key_revealed`.
  - **Try it:** read-only operations run by our server (key never in the browser, phones masked), 20 / 10 min, audit `whatsapp.partner_api_called`.
  - New error code `PARTNER_API_OP_NOT_ALLOWED`. Refused for everyone else; never in the public spec.

- **Recorded voice (Cell24x7) checks, key-press report and health (IVR)** — 2026-11-26
  - Admin → account → Recorded voice: **Test connection**, **Send test call** (owner OK, 3 / h, not billed), **Refresh result**, **Last provider answer** (masked field shape), unknown statuses and 402 count. Audit `voice_api.connection_tested`, `voice_api.test_call_sent`.
  - IVR campaigns: key-press counts (`voiceApi.ivrDigits`), results filter `?digit=`, CSV column **Key pressed**; `call.completed` carries `voiceApi { status, keyPressed, ivrDisposition }`.
  - `GET/POST /flow-audio` open to API keys (`campaigns:read` / `campaigns:write`) and in the public docs.
  - Admin → System → Recorded voice; healthwatch rules `voice-api-unreachable`, `voice-api-uncertain`; a bell for unknown provider statuses.
  - Incoming calls are not available on Cell24x7 (documented). No env change, no migration.

- **WhatsApp call error diagnostics and resilient Meta calling (WCF)** — 2026-11-21 · [ADR 0054](docs/adr/0054-meta-call-errors-and-resilient-calls.md)
  - Show masked Meta code, message, operation and trace id in call records and panel; superadmin error list and read-only Test calling API checks.
  - Continue inbound team/AI routing when `pre_accept` fails, terminate after failed reject/connect, and normalize Meta call SDP.
  - Seven-day `metaCallErrors` retention, account export/erase support and healthwatch counter. Migration `0033-meta-call-errors`; no env changes.

### Fixed

- **Calls on managed numbers through Pinnacle (WPC)** — 2026-12-03 · [ADR 0055](docs/adr/0055-calls-via-pinnacle.md)
  - Incoming and outgoing WhatsApp calls of a managed number run over Pinnacle's Voice Wrapper API with the number's key; Meta direct is optional.
  - Pinnacle has no read of call settings: our panel keeps what was last set here (`calling.settingsSource`), every write sends the whole `calling` object, Read again / the daily job / webhooks never lock the number any more (old locks clear on the next Read again).
  - Readiness: new blocking item `partner_calling`; `meta_direct` is informational. Turning Meta direct off leaves calling off (not "unsupported").
  - Pinnacle's own words on refusals: new error code `WA_PARTNER_CALLING_FAILED` (502); a 404 marks "Pinnacle refused calling" with its message (numbers masked).
  - Test calling API runs real read-only Pinnacle checks (key, webhook, calls API, permission); steps may be informational (`ok: null`) and carry `httpStatus`.
  - Partner API reference lists the calling endpoints. No env change (`PINNACLE_VOICE_BASE_URL` stays unset), no migration.
  - Live follow-up (3 Dec): call hours that are off with no time slot are left out of the settings write (Meta refuses an empty weekly list); Meta's own error relayed by Pinnacle is kept on the number (`calling.lastError`).

- **Meta error logs never carry the request token** — 2026-11-26: Meta sometimes quotes the token in its error text; the warn log now redacts it (WCF follow-up).
- **Production index step includes Meta call errors** — 2026-11-26: `db:sync-indexes` now registers `MetaCallError`, so its 7-day retention index is built on deploy (WCF follow-up).

- **Incoming WhatsApp calls reached a disconnected copy of the number** — 2026-11-25
  - A number connected before (now disconnected) and added again as a managed number has two rows with one phone number id. The calls fast path took the first row it found.
  - On the old row, every incoming call was refused as "Calling paused by WhatsApp": no token, so terminate failed with `AppError`. The team was never rung, the AI never answered, and the chat opened on the old number.
  - It now takes the active row only, as the webhook worker already did.
- **Test calling API** has a new **send** check: a terminate of a call id that doesn't exist (no call is placed). Meta's `10` / `200` there means our app may read the WhatsApp account but not place or answer calls on it. The fix is App Review Advanced access for `whatsapp_business_messaging`, plus a Multi-Partner Solution with the partner for a number on the partner's credit line.

- Inbound messages and delivery statuses no longer scan an account's messages (partial indexes were not used).
- Sends no longer answer 500 when many hit one wallet at once.

### Added

- **Calls via Meta direct for managed (Pinnacle) numbers (PMC)** — 2026-11-21 · [ADR 0053](docs/adr/0053-managed-number-meta-direct-calling.md)
  - Number details → Calling → **Calling on karo (Meta direct)**:
    - Our Embedded Signup for the same WABA / number. A superadmin can also paste a System User token.
    - Token checks, our app subscribed with `calls`, calling ON at WhatsApp. Progress steps; **Check / Fix**, **Calling off**.
  - Messages, templates, campaigns and the credit line stay on Pinnacle. Only calls (start, pre-accept, accept, reject, terminate, settings, permission status) use Graph (`callingClientFor`).
  - Meta webhook keeps only `calls` / `account_settings_update` for such numbers, and the relay's `calls` copies are dropped (no duplicates).
  - Token health:
    - daily check; bell `whatsapp.meta_calling_broken`;
    - healthwatch `wa-meta-calling-broken`;
    - Admin → System counts;
    - calling `unavailable / meta_calling_broken` while broken.
  - API:
    - `GET/POST/DELETE /whatsapp/channels/:id/meta-calling`, `POST …/meta-calling/check` (+ admin twins).
    - Migration `0032-wa-meta-calling`, env `WA_META_CALLING_ENABLED`.

- **Superadmin full access + WhatsApp calling (SAC)** — 2026-11-21 · [ADR 0052](docs/adr/0052-superadmin-full-access-and-wa-calling.md)
  - Superadmin **Full access** login-as (4 h, extend to 12 h): everything the owner can do, calls too; danger actions (account export / delete, contact erase, ownership, owner password / sessions, API keys) ask for the superadmin's own password + code (`STEP_UP_REQUIRED`); Add money stays refused; every write audited with the superadmin; login-as sockets don't ring unless **Ring me too**.
  - Meta webhook verified and repaired at onboarding (`subscribed_apps` + app fields `messages`, `calls`); **Webhook check / Fix** on numbers and for superadmins; bell `whatsapp.webhook_missing`, healthwatch `wa-webhook-missing`. Migration `0029-wa-webhook-status`.
  - **AI se incoming calls uthao**: the switch (AI first / AI only / advanced team first), validation (program, call audio, wallet, calling on), fallback to the team when the AI can't start, missed WhatsApp calls become callback tasks, account default for new numbers (`GET/PUT /whatsapp/incoming-default`, migration `0030-wa-incoming-default`), **Stop live AI calls**.
  - **Schedule AI call** from the inbox / contacts (`/whatsapp/scheduled-calls`, migration `0031-wa-scheduled-calls`): exactly-once runner, dial checks at the time, one window shift, retries, skip reasons, chat lines, bells, webhooks `whatsapp_call.scheduled` / `.scheduled_skipped`; the AI agent's callback becomes a scheduled call.
  - **Switch to Meta direct** for managed (Pinnacle) numbers on the same record (`POST /whatsapp/channels/:id/switch-to-meta`).
  - Calling hardening: `metrics.firstAudioMs` + healthwatch `wa-ai-latency-high`, no redial after a connect Meta never answered (a late call is terminated), optional TURN relay (`WA_TURN_*`).
  - Env: `LOGIN_AS_FULL_ENABLED`, `WA_SCHEDULED_CALLS_ENABLED`, `WA_TURN_URLS`, `WA_TURN_USERNAME`, `WA_TURN_CREDENTIAL`.
  - Fixed: Pinnacle `getwebhook` answers a list (adding a managed number failed with `PINNACLE_WEBHOOK_NOT_SET`).

- **An account's own SIP trunk (no env change)** — 2026-11-07
  - Admin → account → **SIP trunk**: host, port, transport, username + password or IP, caller ID, carrier IPs; saved (password sealed), pushed to Asterisk over ARI at once and after every restart (sorcery memory), status from Asterisk's check. The account moves to the phone line and gets the caller ID as a number; its calls dial `PJSIP/<number>@acc-<accountId>`. `SIP_HOST` in `asterisk.env` is optional now. `GET/PUT/DELETE /admin/accounts/:id/sip-trunk`; audit `account.sip_trunk_changed`.
- **AI agents speak the customer's language** — 2026-11-07
  - "Follow the customer" now replies in whatever language the customer speaks (Hindi, English, Hinglish, Marathi, Gujarati, Bengali, Punjabi, Tamil, Telugu, Kannada, Malayalam, Odia, Urdu…) on SIP and WhatsApp calls; the voice follows the reply's language.
- **Cell24x7 login per account** — 2026-11-06
  - Recorded-voice campaigns can run on an account's own Cell24x7 token (checked, sealed, last 4 shown) with its own caller ID, IVRs and result webhook (`/webhooks/voice-api/a/:account/:key`); `PUT /admin/accounts/:id/voice-api/credentials`, `POST /admin/accounts/:id/voice-api/webhook`. Login / credit errors pause only that account and ring its owners. Results of one login never settle another login's batch.
- **Incoming phone calls (Phase 20)** — 2026-11-06
  - Trunk calls reach the API process's inbound ARI app (`SIP_INBOUND_ENABLED`); per-number routes: AI (flow / agent), team in the browser (first answer wins), AI then team, team then AI; greeting, ring list and time, call hours with after-hours message / AI / no answer.
  - Checks before the answer: number and account, spam guard per caller, trunk channels (optionally reserved for incoming calls), wallet hold at the incoming minute price (`inboundCallPerMinuteMicros`); the caller becomes a contact.
  - Missed calls: `calls.missed` (reason, callback), Calls → Missed, bell `call.sip_missed`, webhook `call.missed`; calling the customer back closes them.
  - API: `GET /phone-numbers/inbound`, `PATCH /phone-numbers/:id/inbound`, `POST /calls/:id/answer|decline|callback-done`, `GET /calls?missed=`; public `/resources/phone-line` → `inboundNumbers`; `call.*` webhooks carry `did`; calls export adds "Number called" and "Missed reason". Migration `0026-inbound-sip`; ADR 0051; lab caller `deploy/asterisk/lab/call-in.sh`.
- **Public API docs and resources (DOCS)** — 2026-11-05
  - `GET /resources/{flows,agents,whatsapp-numbers,contact-lists,segments,phone-line,ivrs,wallet}` with scope `resources:read`; WhatsApp bulk campaigns with API keys (`whatsapp-campaigns:read` / `:write`); `POST /campaigns/{id}/estimate` for keys. Scopes 13 → 16.
  - Webhook events `whatsapp_campaign.completed` / `.paused` (13 events); `campaign.completed` gains `line`; webhook samples match the real payloads.
  - Every public route (72) has an operationId, description, `x-scope`, examples and its error answers, enforced by `tests/docs/public-spec-quality.test.ts`; 16 guides (`docs/api`) with generated scope / error tables; Postman collection `GET /api/v1/postman.json`; docs page download bar; `npm run docs:audit`, `npm run docs:smoke` (every example against the app).
  - Fixed: bulk campaign `createdBy` / audit for API keys; public spec server URL (no double `/api/v1`); route matrix covers the WhatsApp call quote.
- **Recorded-voice / IVR campaigns (Cell24x7 Voice API, VAPI)** — 2026-11-05
  - SIP / Normal call campaigns can play one recorded audio or a Cell24x7 IVR menu: safe batches (wallet hold → submit → capture), calling-window and redial checks, Stop between batches, uncertain submits never resent (superadmin resolves), results by secret webhook + `/details` polling, call rows for contact history.
  - Superadmin: per-account enable + IVR assignment, `voiceApiPulseMicros` price, Admin → System status / webhook registration. Migration `0025-voice-api`; env `VOICE_API_*` / `CELL24X7_*` (off by default). Guide: `docs/integrations/cell24x7-voice.md`.
- **Phase 19 — resellers and campaign channels** — 2026-11-05
  - Open business/reseller signup, reseller customer accounts and atomic credit transfers, audited view/act sessions with sensitive actions blocked.
  - SIP / Normal, bulk WhatsApp templates and WhatsApp call campaigns; published flows or active agents, per-number consent, ask-first permission runs and unanswered limits.
  - Shared Redis sender pacing: Business App/coexistence/unknown 18/sec; confirmed regular Cloud API 75/sec; lower limits, tiers and wallet guards remain.
  - Recurrence, durable header media/location, mixed-market/category estimates, transactional counters, retry-safe reports and formula-safe CSV exports.
  - Same-WABA template approval/media scoping and sender/contact selling-price quotes. Additive migrations 0023/0024; see Phase 19 sign-off for local evidence and live checks.

- **Phase 18B — WhatsApp calling go-live** — 2026-11-04
  - Calling on / off is read back from WhatsApp; a change it didn't apply answers `CALLING_SETTINGS_NOT_APPLIED`.
  - `GET /whatsapp/channels/:id/calling/readiness`: 10 checks (Cloud API, messaging limit, verification, `calls` webhook, app permission, Meta status, restrictions, last call event, call audio, prices); blocking items stop the switch.
  - `contacts.waCallPermission` + filter `whatsappCallPermission`; bulk permission requests (`POST /whatsapp/call-permissions/bulk`, job `call-permission-bulk`, migration `0020-call-permission-runs`); single requests can pick the template.
  - System status `whatsappCalls`; healthwatch rules `wa-media-no-public-ip`, `wa-call-setup-failing`.

- **Phase 18 — SIP telephony** — 2026-11-03
  - Asterisk 22 kit (compose profile `sip`), ARI client, RTP / G.711 bridge, SIP call leg with causes, AMD and transfer; `npm run sip:lab` / `test:sip` / `perf:sip`.
  - Accounts move to the phone line one by one (superadmin); phone numbers and caller IDs; real SIP calls hold, bill (pulse, trunk cost) and record like other calls.
  - Trunk channels and calls per second shared by every process; toll-fraud number and spend guards; System SIP card and healthwatch rules.
  - A hangup during an AI turn keeps the disposition it decided.

- **Phase 17 — production kit** — 2026-11-03
  - `deploy/production` kit and `release.sh` (one-command release with backup, call wait and rollback), build identity in `/health`.
  - `sync-client-repo.sh` release tags for the client repo; `storage:migrate-to-s3`; backup and release results recorded.
  - `GET /admin/system`, healthwatch checks, `POST /csp-report`, Redis wallet lock across API and worker.

- **Phase 16 · Batch 3 (T16.7–T16.11) — compliance, hardening, load checks** — 2026-11-02
  - Compliance page and CSV, opt-out words, consent warnings, calling-hours ceiling.
  - Superadmin two-step sign-in, per-account API key limits, a rate limit inventory, audit kept for 2 years.
  - Load checks: `perf:inbox`, `perf:api`, `perf:ws`, `perf:soak`; results in `docs/ops/capacity.md`.

- **Phase 16 · Batch 2 (T16.4–T16.6) — sensitive fields, erasure, account export and delete** — 2026-11-02
  - A custom field marked sensitive is sealed at rest. Lists and API keys get the mask; calls and templates get the real value.
  - `POST /contacts/:id/erase`, bulk erase and suppressions: a leak scan over two accounts proves nothing is left (ADR 0048).
  - `POST /account/export` (streamed zip) and `POST /account/delete` (7 days to cancel, then a resumable purge). Migration `0018-security-privacy`. New permissions `contacts.erase`, `account.export`, `account.delete`.

- **Phase 16 · Batch 1 (T16.1–T16.3) — threat model, dependency and header fixes, key rotation** — 2026-11-01
  - `docs/security/THREAT_MODEL.md`, `DATA_MAP.md` (a test requires every model) and `docs/ops/secret-rotation.md`.
  - `npm audit --omit=dev` reports 0. In production `/api/v1/openapi.json` serves the public spec unless `API_DOCS_ENABLED`. `HSTS_BY_PROXY` ends the double header. `npm run check:headers` tests each DNS address.
  - Secret box v2 names its key; `ENCRYPTION_KEYS_OLD` and `npm run keys:reseal` rotate keys without downtime (ADR 0047).
- **Superadmin Add account: password instead of invitation** — 2026-11-01
  - The superadmin sets the owner's password when creating an account; the owner is active at once and no e-mail is sent.
  - `POST /api/v1/admin/accounts/:id/owner-password` replaces `resend-owner-invite`: it sets a new password and ends the owner's sessions. An owner invited earlier becomes active.

- **Phase 15 · Batch 3 (T15.8–T15.10) — public docs, dev mocks, seeds, perf, security, sign-off** — 2026-11-01
  - `/api/docs` is always served; in production it lists only the Public API routes, with guides from `docs/api/` (`GET /api/v1/openapi.public.json`). Node, Python and PHP signature samples; Node and Python run against the golden vectors.
  - Dev mocks: `/mock/payment-link`, `/mock/webhook-receiver` (checks signatures, last 50 receipts, no payloads), `/mock/dev-receiver`.
  - `db:seed` adds a demo key, a webhook, two rules and a paused sheet. `npm run perf:webhooks`: 25,000 / 25,000 deliveries, p95 29 ms. Security: every key route isolated, scope × route matrix.
  - Fixed: after-call rules never ran for unanswered, too-short or insights-off calls; those calls now also send `call.insights.ready`.
  - Tests 3532 → 3555, coverage 96.08 / 87.42 / 95.72 / 97.6. Playwright 163 / 163 twice; backend log grep (9,389 lines) → 0.
  - Docs: ADR 0045, `docs/setup/webhooks.md`, runbook, `docs/ops/release-phase-15.md`, sign-off. Not done: 50 rps API perf, per-account key limits.

- **Phase 15 · Batch 2 (T15.5–T15.7) — WhatsApp after calls, Google Sheets, integrations screens** — 2026-10-30
  - Flow "Send WhatsApp" steps now send after the call settles. After-the-call rules (≤ 20) match on outcome, mood, promise, missed calls in a row and call kind, and send at "now", "after N minutes" or "the next calling hour". `postcall.send` re-checks opt-out, DND, template approval, wallet and the marketing limit. Every skip is recorded with an exact reason, and `GET /calls/:id/after-call` lists them.
  - Scheduled Google Sheet imports (published CSV, once / hourly / daily, ≤ 5 per account) run through the file-import pipeline into their own list. There is an Apps Script receiver for sending events to a sheet, plus Zapier / Make / n8n guides.
  - Fixed (hotfix `0053a8d` on `main`): a Tech Provider app gets code 10 for the WABA field `primary_funding_id`, which stopped every number at "Action needed". `getWaba` now reads the WABA without it.
  - Tests 3479 → 3532, coverage 96.07 / 87.4 / 95.68 / 97.59. Playwright 158 / 158 (second run). The first run had 9 load flakes (sign-up timing out under load); all 31 tests in those files passed alone. Backend log grep (8,779 lines): full API keys, `whsec_` secrets, signatures, phones, names, message texts and summaries → 0.

- **Phase 15 · Batch 1 (T15.1–T15.4) — public API, outbound webhooks** — 2026-10-30
  - One API, two auths (ADR 0045): the dashboard routes for contacts, calls, insights, campaigns, reports, exports, templates and WhatsApp AI calls accept an `X-API-Key` with the route's scope (`access({ permission, scope })`); 13 grouped scopes; keys get an IP allowlist, an expiry, per-key limits (600 reads / 60 writes a minute), a 7-day request log, daily usage and `PATCH /api-keys/:id`; `externalRef` on calls and messages; migration `0017-integrations`.
  - Contacts upsert by phone / externalId and bulk upsert (≤ 1,000, a result per row); `POST /messages/template` / `/text` and `GET /messages/:id` through the inbox send path (`origin: api`, Idempotency-Key required); `POST /calls` `variables`; keys see approved templates only. The API never clears an opt-out or DND.
  - Outbound webhooks (ADR 0046): outbox + one job per attempt (1 m, 5 m, 30 m, 2 h, 12 h), HMAC-SHA256 over the raw bytes (golden vectors from openssl), secret rotation with a 24 h overlap, auto-disable after 5 events given up or 24 h failing (notification + e-mail + audit), test event, delivery log, replay; the URL guard (moved to `shared/net`) runs at save and at every delivery. All 11 events wired, one per real change.
  - External-client integration test: an API key and a local receiver → contact → call → signed `call.completed` → the same result from `GET /calls/:id`; template → `whatsapp.message.status` sent / delivered / read.
  - Tests 3331 → 3479, coverage 96.17 / 87.72 / 95.88 / 97.67. Flakes (pass alone 3 / 3): two `dispatcher.test.ts` cases under full-suite load.

- **Phase 14 · Batch 3 (T14.9–T14.10) — demo history, perf, security, sign-off** — 2026-10-28
  - `db:seed` (and the staging review demo, as test traffic) adds 60 days of report history: calls of every kind with "Demo:" insights, WhatsApp messages with statuses, AI charges through the engine, rollups rebuilt (no OpenAI calls).
  - `npm run perf:reports` (throw-away `cav_perf`): 100,000 calls + 500,000 messages over 400 days → every report tab ≤ 225 ms p95 over 7 / 30 / 365 days, index scans only, recount 0 differences.
  - Security tests: every new route isolated per account (404), permission matrix snapshot, unsubscribe rate limit, no phones / summaries in audit details. DEV-only `POST /api/v1/dev/jobs/calls-purge|inbox-retention|reports-email` for E2E.
  - Docs: sign-off, OpenAI costs of insights / transcription / chat summaries, staging runbook (recount, reconcile, report e-mails, retention), ADR notes, README.

- **Phase 14 · Batch 2 (T14.5–T14.8) — team-call transcription switch, exports, report e-mails, data retention** — 2026-10-27
  - `PUT /account/insights-settings { transcribeHumanCalls }` (T14.5).
  - Record exports: `POST /exports/calls|messages|report`, `GET /exports[/:id]` on the export-job pipeline (CSV / XLSX, calls-list filters, masked phones unless `contacts.export`, AI summaries on request, message metadata only, 200k rows, one at a time, download names without personal data); contact exports no longer list them.
  - Report e-mails: own subscriptions (≤ 5), hourly `reports-email` job (account-local hour; daily / weekly / monthly; once per period; re-checked before delivery), `reports.digest` (numbers only), signed 90-day unsubscribe (page click + RFC 8058 one-click `List-Unsubscribe`).
  - Per-account retention (`GET / PUT /account/retention`, superadmin `PUT /admin/accounts/:id/retention-cap`): purge jobs per account then at the platform default, batched and resumable; recording-only purge keeps the call (`recording.deletedAt`); rollups untouched. Error codes 90, audit actions 138.
  - Tests 3275 → 3320, coverage 96.18 / 87.68 / 95.92 / 97.69. E2E 151 / 151 twice; backend log grep (8 392 lines): phones, summaries, tokens, passwords, SDP, unmasked e-mails → 0.

- **Phase 14 · Batch 1 (T14.1–T14.4) — rollups, post-call insights, reports API, transcription + chat summaries** — 2026-10-27
  - Daily report rollups (`statsDaily`) from one set of metric rules (`docs/analytics/METRICS.md`, ADR 0043): an analytics sweep every minute counts changed calls, WhatsApp messages and charges and applies only the difference (`analyticsMarks`), so late Meta durations and status webhooks never double count; `npm run analytics:rebuild`, a nightly recount of the last 3 days (fixes + tells the superadmins) and migration `0015-analytics` (backfill) use the same rules; purges keep the rollups (25 months).
  - Post-call AI (ADR 0044): summary, outcome from the account's dispositions, sentiment and key facts (promise date / amount, callback, dispute, wrong number) for every answered call with a transcript — structured output, prompt with the transcript as data, charged once per version; flows, AI agents and people always win over the AI's outcome; regenerate, outcome by hand, settings, dispositions editor (migration `0016-insights`, existing calls never charged).
  - `GET /reports/:tab` (overview, calls, whatsapp, templates, campaigns, flows, agents, team): KPIs with the previous period, day series, a table; account-local ranges ≤ 366 days, one slice at a time, cached 60 s, ETag / 304. Calls list filters by outcome, sentiment, promise, summary, answered by and number.
  - Recorded human calls are transcribed when the account asked (stereo split → speech segments → `stt` turns, rate card `sttPerMinuteMicros`); WhatsApp chat summaries on demand or on close.
  - Fixed: the seeded promise call flaked under full-suite load. Tests: 3198 → 3275, coverage 96.11 / 87.53 / 95.88 / 97.64.

- **Phase 13 · Batch 1 (T13.1–T13.4) — Meta 2026 changes, legal pages, deploy artifacts, ops tooling** — 2026-10-26
  - Embedded Signup v4 session info (`waacId` → channel `waacId` / `wabaKind`, migration `0014-meta-2026`), Graph API v26.0 by default, `account_review_update` / `account_alerts` kept as deferred events, Meta's account model audit in ADR 0037.
  - `GET /health` (also `/api/v1/health`) names the running build (`version`, `commit`, `builtAt` from `GIT_SHA` / `BUILT_AT`); `HOST` env (the API listens on loopback behind nginx); SIGTERM closes live WebSockets before draining HTTP (fixed: an open socket hit the 15 s shutdown timeout). Fixed: with `HOST` defaulting to 0.0.0.0 the API stopped answering on IPv6 (`localhost` = ::1) — `HOST` is optional again.
  - Staging: Dockerfile (non-root, compiled ops tools), `deploy/staging/` compose, nginx (TLS, HSTS, CSP report-only first, no query strings in logs, readiness blocked from the internet), env templates, deploy / rollback / status / backup / restore / healthwatch / tools scripts, `deploy-from-mac.sh`, a manual GitHub Actions workflow; `npm run staging:demo`, `npm run smoke`; ADR 0025 accepted, ADR 0042; runbook `docs/ops/staging.md`, Gate A list.
  - Local production rehearsal: first deploy 180 s, next 39 s, automatic rollback on a failing release, manual rollback 2–3 s, drain 1.2 s, logs free of secrets. Tests: 3162 → 3195, coverage 96.09 / 87.68 / 95.78 / 97.66; Playwright 151 green twice (frontend repo).

- **Phase 12 · Batch 3 (T12.9–T12.12) — frontend, E2E, sign-off** — 2026-10-26
  - Backend for the screens: `PublicUser.callAvailability` in the session; the rate card API keeps `kind` optional for messaging clients and documents the call price fields; `WA_CALL_WINDOW_IGNORED` (fake Meta only, refused in production) for dev / E2E calls at any hour; call hours cases shared with the frontend.
  - A dropped agent socket (close 1006) gets 15 s to rejoin the same call with a fresh media ticket (customer media, recording and billing stay on the session); `metrics.whatsapp` (setup, packets, loss, jitter, `rttMs: null`) saved at call end and shown on the call view; `call.ended` to the agent carries the duration.
  - Fixed (each with a regression test): `call.status` events missed `provider`; the panel reason was always `no_permission` (now `declined`, `requested`, `request_limit`); a permission WhatsApp no longer has showed as allowed (now `revoked`); the fake didn't count rejected calls toward revocation.
  - Gap test: account views of a WhatsApp call charge (call view, ledger list, one line, CSV) show the selling price only. Calling tests check that no UDP socket stays open and that logs carry no SDP, ICE data, keys or the customer's number.
  - E2E (frontend repo): 4 calling specs, 23 tests; 148 green twice; logs clean. Tests: 3141 → 3162, coverage 96.08 / 87.66 / 95.80 / 97.66. [Phase 12 sign-off](docs/phases/PHASE_12_SIGNOFF.md).

- **Phase 12 · Batch 2 (T12.5–T12.8) — WhatsApp calling: permissions, calls, routing, charges, API** — 2026-10-25
  - Call settings per number (Meta first: status, call icon, call hours with holidays, callback permission; inbound route team / AI / AI → team, ring timeout, ring list; daily + webhook sync; calling restrictions kept on calling, not the whole number) and call permissions (Meta's `call_permissions` before every call and request, interactive request in the window / approved template outside, replies incl. callback, our + Meta's limits, 4 unanswered → revoked, hourly expiry sweep).
  - Business-initiated calls by an agent (browser leg through the bridge, hold, keypad) or an AI program, behind one dial guard (number → account → customer + TRAI window → limits → program → Meta permission); user-initiated calls claimed by one server, contact by phone then BSUID, call hours, team ring to available online users (Redis presence leases) with first-wins answer, decline, missed calls (bubble + bell), AI routes and the AI → team handoff on the same session and recording; agent actions reach the call's server over the bus; one agent, one call.
  - Charges in 6-second pulses on Meta's terminate duration (our measured time after the late-terminate grace, reconciled hourly), call + AI holds with extensions, customer-pays fee only, free user-initiated calls; superadmin calling rate card (CSV import with tiers + diff), call price settings, account override, margin rows `call`; `GET /wallet/rates` per-minute prices; stale call-hold reaper (`billing.whatsapp_call_reap_holds`).
  - API §14f (settings, permissions, calls, answer / decline / hold / transfer, media ticket, availability), simulator 12 calling kinds + `POST /dev/meta/calls/user-call`, Demo Finance calling seed, `npm run dev:calls-wa` (the real server over HTTP), ADR 0041, security §13, compliance §12, setup guide §15 (real-device checklist).
  - Hardening (laptop): 50 concurrent loopback calls with recording ≈ 1.4 s (setup 0.4 s, 1.7 s CPU, +90 MB); 1,000 permission replies ≈ 0.5 s; 200 calls × 10 racing settles ≈ 7.9 s, each charged once; 3 nodes on one Redis with an owner killed — every orphan failed and terminated once.
  - Fixed before commit: the calling router answered 401 for every unknown `/api/v1` path; an agent's claim stayed after a failed Meta connect; the calling seed wrote a partial calling settings block on numbers saved before migration 0013.
  - Fixed (found by the manual check): a missed call with nobody online to ring sent no bell (now everyone who can answer, or the number's ring list); the WhatsApp seed tests shared the dev server's fake Meta state.
  - Manual HTTP + media check (two server processes, one Redis): every item of the Batch 2 list passed; logs clean. Tests: 3074 → 3141, coverage 96.08 / 87.55 / 95.77 / 97.66.

- **Phase 12 · Batch 1 (T12.1–T12.4) — WhatsApp calling foundation** — 2026-10-24
  - PoC gate passed (ADR 0040): `werift` WebRTC in our process + Opus (WASM) + the Phase 7 resampler on loopback against a Meta-like ICE-lite peer — 20 / 20 runs, setup ≈ 140 ms, 30 s silent keep-alive, 1 / 10 / 20 parallel calls at ≈ 1–2 % of one core and < 6 MB each; `npm run poc:wa-call`.
  - Models: channel `calling` (Meta's call-hours rules, routing, permission request text), call permissions per account × number × contact, WhatsApp call fields, call bubbles and call interactive kinds, contact BSUID, user call availability, account call settings + price override, calling rate cards, call price settings, the `whatsapp_call_charge` ledger type; migration `0013-whatsapp-calling`; 83 error codes, 127 audit actions, 31 notification types, 4 WS events, `calls.answer` + `whatsapp.calling.manage`; `WA_MEDIA_*` env.
  - Meta client: connect / pre_accept / accept / reject / terminate, call settings, call permissions (phone or BSUID), call analytics, call webhooks and payload builders (re-checked on Meta's pages), `mapCallError`, SDP / ICE scrubbing; the fake Meta places and takes calls with a WebRTC customer (`FakeWaUser`), Meta's permission limits and knobs `00020`–`00030`; `GET /dev/meta/calls`.
  - `WhatsAppCallLeg` (a Phase 7 call leg for WhatsApp: jitter buffer, paced audio, silent keep-alive, keys, media timeout, terminate on hang-up) and the call-control bus (call owners, inbound claims, first-wins answers); hangups now reach the server running any call (`POST /calls/:id/hangup` → 202 when forwarded); calls webhook fast path; Phase 9 `calls` events marked ignored.
  - Fixed: the opusscript wrapper corrupted audio once ~100 codecs were alive (stale WASM heap views, byte pointers on 16-bit views) — the codec drives the WASM module directly; a lone ICE candidate line in a Meta error kept its IP after scrubbing.
  - `npm run dev:calls-wa -- --poc`: a business call to the fake customer on loopback — both tones heard, a key received, numbers only. Tests: 2972 → 3074.

- **Phase 11 · Batch 3 (T11.7–T11.12) — frontend, E2E, sign-off** — 2026-10-24
  - Backend for the screens: the account WhatsApp price override on `GET /admin/accounts/:id`, the chat id on WhatsApp ledger rows (`breakdown.waConversationId`) and the WhatsApp breakdown fields in the ledger schema, validator cases shared with the frontend, the fake's `_reject` knob approves an edited template.
  - Fixed: the account ledger exposed Meta's cost, the markup and the platform fee of WhatsApp charges (account views now show the selling price only; superadmin views keep the split).
  - E2E (frontend repo): 4 template / billing specs, 125 tests green twice; logs clean. ADR 0039, docs and the [Phase 11 sign-off](docs/phases/PHASE_11_SIGNOFF.md).

- **Phase 11 · Batch 2 (T11.5–T11.6) — template sends, API, superadmin WhatsApp billing, dev tools** — 2026-10-23
  - Template sends from the inbox and the contact page (window bypass, variables from contact fields formatted like the app, media / location headers, buttons), marketing rules (opt-out / DND / stopped marketing, 1 per contact per 24 h), every sent message priced and held first (service replies, retries, confirmations), template error effects, usage counters, `POST /whatsapp/price-preview`.
  - `/api/v1/whatsapp/templates` (list without bodies, detail, create / edit / submit / delete, variables, media example, call permission, sync; rate limits), wallet WhatsApp prices / budget / usage, superadmin rate card import + diff + save, global settings, account override, margin + reconciliation reports; simulator 58 kinds; Demo Finance templates in `db:seed`; ADR 0039, api.md §14e, security §12, compliance §11, setup guide §14 (real-WABA checklist).
  - Hardening: 500 sends on a wallet that runs out, 10,000 billable statuses, a 1,000-template sync, a 250-market CSV, the reaper over 5,000 stale holds (now one transaction per account).
  - Fixed (found by the manual HTTP check): Meta's APPROVED after an edit was dropped as a duplicate webhook (template values carry no time) — the entry time is now part of the key for template fields.
  - Tests: 2881 → 2928.

- **Phase 11 · Batch 1 (T11.1–T11.4) — WhatsApp templates + message charges foundation** — 2026-10-23
  - Models: templates, Meta rate cards, platform settings, daily Meta reconciliation; template / billing fields on messages, ledger, wallets, contacts, accounts and numbers; migration `0012-templates-billing` (placeholder INR card IN + OTHER, 15 % markup, 72-hour holds); env `FAKE_META_TEMPLATE_REVIEW_MS`; 10 error codes (69), 12 audit actions (118), 7 notification types (26), the `whatsapp.template.updated` WS event, `templates.read` / `templates.manage`.
  - Meta client: template list (paged) / create / edit / delete, header example upload, pricing analytics, the template message payload, template error mapping and webhook schemas (re-checked on Meta's references); the fake reviews templates (name knobs), reports PMP pricing and has number knobs `00010`–`00013`.
  - Template management with every Meta rule, edit windows and the 30-day name lock, sync, call permission template, variable sources, header examples; the four template webhooks and marketing preferences through worker hooks with a backfill, daily sync, sync after a connect; bells to template managers + the creator, e-mails for rejected / disabled.
  - Message charges: price per message (market × category, markup rounded up to the paisa, fixed prices, platform fee, customer-pays accounts), Meta CSV import + diff, hold → capture / release / late charge in the engine, a status hook (charged once Meta delivers), the 72-hour hold reaper and the daily Meta reconciliation; `npm run dev:templates`.
  - Fixed: the call-hold reaper released (and logged errors for) every held ledger row, WhatsApp holds included — now `call_charge` only; a sent-then-failed WhatsApp message was charged because `sent` already carries `billable: true` — charges now wait for `delivered` / `read`; a fake status test waited on the database instead of the queue (test-only).
  - Tests: 2712 → 2881.

- **Phase 10 · Batch 3 (T10.7–T10.12) — Phase 10 complete** — 2026-10-23
  - Frontend Inbox page, composer (every free-form type incl. browser voice notes), contact panel, Settings → Inbox, business profile editor, entry points — see the frontend CHANGELOG.
  - Fixed (found by the inbox E2E run): `POST /inbox/conversations/:id/messages` (also an idempotent resend) and `POST /inbox/messages/:id/retry` answered without the reply quote and sender name the live event carries (`2cae0a2`).
  - Playwright: 26 inbox tests (5 specs, 103 total, green twice); backend logs of the run free of customer texts, names, test numbers, file names, wamids, Meta media URLs, tokens, `Bearer`, `sk-` and the E2E passwords.
  - Sign-off: [PHASE_10_SIGNOFF.md](docs/phases/PHASE_10_SIGNOFF.md).
  - Tests: 2711 → 2712 (frontend 803 → 1048).

- **Phase 9 → Phase 10 · Batch 2 (T10.5–T10.6) — WhatsApp inbox API, dev tools, hardening** — 2026-10-23
  - `/api/v1/inbox`: conversations (filters, search with snippets, cursor), detail, messages (older pages / around a message), contact panel, send every type + notes (idempotent, `rl:inbox-send:`), uploads (`rl:inbox-upload:`), read / unread, typing, assign, close / reopen, block / unblock, start chat, media links, retries, summary, config; `/api/v1/account/inbox-settings`; business profile + photo; `conversation:<id>` topics with `inbox.read`; public contacts show their WhatsApp profile; OpenAPI for every path.
  - Simulator: 29 inbox kinds (44 in total) through the real pipeline, fake media route, fake sends view; seed: demo chats for "Demo Finance"; hardening tests (1,000 inbound, 200 parallel sends, download crash, 5,000-message history, 20,000-message retention, 10-minute remux) — the history import now inserts per thread in one batch.
  - ADR 0038; api.md §14d (and §14 now says webhooks come in Phase 15), security.md §11, compliance notes §10, setup guide §12 / §13 (real-number checklist).

- **Phase 9 → Phase 10 · Batch 1 (T10.1–T10.4) — WhatsApp inbox foundation** — 2026-10-23
  - Conversations, messages (every type, every field declared), composer uploads; contact WhatsApp profile, DND `whatsapp` source, account inbox settings (Hinglish / Hindi keywords, confirmations, read receipts on); migration `0011-inbox`; env `INBOX_RETENTION_DAYS` (90), `FAKE_META_STATUS_DELAYS_MS`; 5 error codes, 11 audit actions, 2 notification types, 5 WS events.
  - Meta client: send every type, read + typing, media upload / URL / allowlisted download, block, business profile; fake Meta with wamids, auto statuses, knobs, signed media.
  - Inbound pipeline (every type, contacts, conversations, media downloads, statuses, opt-out / opt-in, coexistence import, backfill of deferred events) and outbound (validation, window, idempotency, send job, retries, read receipts, typing, notes), browser voice notes (WebM → OGG / Opus remux), 90-day retention job; `npm run dev:inbox`.
  - Fixed: opt-out / opt-in keywords now apply in message order (a START processed before an earlier STOP left the customer opted out).

- **Phase 9 · Batch 3 (T9.8–T9.12) — Phase 9 complete** — 2026-10-22
  - Frontend WhatsApp → Numbers, connect wizard, superadmin tools, notifications, dashboard card, `/data-deletion` — see the frontend CHANGELOG.
  - Simulator kind `phone_number_added` (only-WABA numbers get their number through the pipeline).
  - Fixed: simulated account updates for a number without a display number sent `phone_number: ""` (schema failure; the effect never happened).
  - Playwright: 16 WhatsApp tests (4 specs, 77 total, green twice); backend logs of the run free of tokens, codes, PINs, test numbers, payload texts, `Bearer`, `sk-` and the E2E passwords.
  - Sign-off: [PHASE_9_SIGNOFF.md](docs/phases/PHASE_9_SIGNOFF.md).
  - Tests: 2203 → 2463 (frontend 737 → 803).

- **Phase 9 · Batch 2 (T9.5–T9.7) — WhatsApp health, Meta callbacks, admin, API, hardening** — 2026-10-22
  - Daily `whatsapp-health` job; Meta deauthorize + data deletion callbacks with a public status lookup; superadmin WhatsApp status / events + replay / billing mode / force disconnect / manual connect / account summary; dev webhook simulator (15 kinds through the real pipeline).
  - `/api/v1/whatsapp` API (config, numbers, Embedded Signup connect, rename, sync, retry setup, PIN, coexistence sync, disconnect) with roles, impersonation block, suspended read-only, 503 when off, `rl:wa-connect:`; OpenAPI for every WhatsApp / Meta / admin / dev path.
  - Seed: "Demo Finance" WhatsApp number via the fake signup + three events; `dev:whatsapp --account --event`.
  - Hardening: 1,000-event burst, worker restart, parallel same-code connect, migration down / up. ADR 0037, [Meta setup guide](docs/setup/meta-whatsapp.md), README WhatsApp section, compliance notes.
  - Fixed: a Phase 8 dispatcher test raced its own wake on a loaded machine (test-only).
  - Tests: 2203 → 2460.

- **Phase 9 · Batch 1 (T9.1–T9.4) — WhatsApp foundation** — 2026-10-22
  - Models `whatsappChannels`, `metaWebhookEvents`, `metaDeletionRequests` + account `whatsapp.metaPayer`; migration `0010-whatsapp`; env (`WHATSAPP_ENABLED`, `META_*`, `FAKE_META_APP_SECRET`) with production rules; `WHATSAPP_LIMITS`; 7 error codes, 12 audit actions, 6 notification types, 3 emails, `whatsapp.channel.updated`, permissions `whatsapp.read` / `whatsapp.manage`, queue `whatsapp`.
  - `src/core/meta`: Graph client (retries, scrubbed errors, no credentials in logs), deterministic fake Meta (Redis, error knobs), webhook / `signed_request` signatures, zod schemas, fixtures from Meta's samples.
  - Channel service: Embedded Signup connect (granted-WABA check, discovery, duplicate / reconnect, subscribe, platform credit line or customer-paid billing, registration PIN or coexistence syncs), retry setup, PIN, sync, rename, disconnect (never deregisters), statuses with history, WS, audit, notifications + emails.
  - Meta webhook pipeline: verify challenge, signed raw-body POST, sealed idempotent event store, `whatsapp` worker with routing, Phase 9 handlers, deferred fields API for Phases 10–12, retries, purge job.
  - `npm run dev:whatsapp` (fake Meta end to end on the dev DB, counts only).

- **Phase 8 · Batch 3 (T8.10–T8.15) — Phase 8 complete** — 2026-10-22
  - Frontend campaigns list, wizard, live dashboard, results + export, Call now and the campaign entry points — see the frontend CHANGELOG.
  - `GET /campaigns/summary` (dashboard card), `adminPausedCampaigns` on the admin account detail, result rows with `waitReason` (`window`, `daily_cap`, `weekly_cap`, `min_gap`), `AUTH_RATE_LIMIT_MAX` (public auth limit, default 30).
  - Fixed: the OpenAPI document lacked the campaign and top-up schemas; **found by Playwright:** the dry-run minimum gap between two calls was real time (a ×20 run's retries waited 30 real minutes); Call now calls never updated the contact's call facts; Call now on the simulated line could be busy or unanswered (it always answers now). The per-contact caps test now really reaches the dial guard.
  - Playwright: 17 campaign tests (5 specs, 61 total, green twice); backend logs of the run free of phones, names, customer phrases, template texts, `Bearer`, `sk-`, tokens and tickets.
  - Sign-off: [PHASE_8_SIGNOFF.md](docs/phases/PHASE_8_SIGNOFF.md) (gap audit, numbers, deviations, TODOs by phase, pending inputs).
  - Tests: 2197 → 2203 (frontend 666 → 737).

- **Phase 8 · Batch 2 (T8.6–T8.9)** — 2026-10-21
  - Recurring campaigns (daily / weekly in the campaign timezone): one run per occurrence (job scheduler + sweep safety net), skipped while the previous run is active, parent completes after `until`.
  - Notifications: campaign finished / paused / run skipped to the starter + owners + admins; `campaign.paused` email once per automatic pause.
  - Contact filters `lastDisposition` / `lastCalledAt`; contact JSON `lastDisposition`; Settings call caps + calling-window warning; superadmin account limits, emergency pause and admin resume.
  - Campaigns API (`/campaigns` CRUD, preview, estimate, start with Idempotency-Key, pause / resume / cancel, contacts, runs, export), `POST /calls` single call, results export (CSV / XLSX), `campaign:<id>` topic auth, OpenAPI.
  - Hardening tests (100-contact dry run with an overnight window gap, crash recovery, Redis flush, repeated jobs, two dispatchers, failure paths), `npm run bench:campaign`, sample `docs/samples/campaign-100.csv`, campaign seed, ADR 0036, docs.
  - Fixed: dry-run dials paced in virtual time; a contact whose call ended without counting is dialed again; a campaign whose flow can no longer run pauses (`flow_not_runnable`); a waiting campaign picks up a changed window; progress updates never crash the process.
  - Tests: 2132 → 2197.

- **Phase 8 · Batch 1 (T8.1–T8.5)** — 2026-10-20
  - Models: Campaign (mode, pinned flow version, audience, schedule, window, retry, follow-ups, pacing, dry-run settings, stats, history) and CampaignContact (audience snapshot), Call `campaignContactId` / `attempt` / `charged` / provider `dryrun`, busy / no-answer statuses, Contact `lastDisposition`, Account `limits` + `settings.callCaps`; migration 0009, `CAMPAIGN_LIMITS`, env (`TELEPHONY_PROVIDER`, `DRY_RUN_MAX_SPEED`, `CAMPAIGNS_ENABLED`), error codes 44 → 47, audit 71 → 83, `campaign.*` WS events, permission `campaigns.export`, notification types.
  - Calling-window math (`date-fns` 4.4.0 + `@date-fns/tz` 1.5.0, MIT), dial guard (DND, opt-out, per-contact caps, min gap, money, compliance bounds), atomic Redis dial slots (Lua) + rate buckets; web test calls use the slots.
  - Outbound call path (`startOutboundCall`) and the dry-run telephony provider: seeded outcomes, simulated customers per template, scaled clock, virtual billing (never charges).
  - Campaign service: CRUD with revisions, audience preview + resumable snapshot, cost estimate, start / schedule / pause / resume / cancel, flows in use by campaigns.
  - Scheduler + dispatcher + results: per-account dial loop (priority, round robin, window, money gate, slots, rate, claim, guard), result classification (retries into the window, callbacks, promise follow-ups), circuit breaker, auto-pause / auto-resume, sweep every minute, live progress; `npm run dev:campaign`.
  - Fixed: a high-priority campaign now fills the slots before a normal one; shutdown waits for dispatcher ticks and call results in flight; a cancel with hang-up also ends calls that were still being set up or dialed.
  - Tests: 2022 → 2132.

- **Phase 7 · Batch 3 (T7.10–T7.15) — Phase 7 complete** — 2026-10-16
  - Frontend web call tester, calls list and call detail, test call entry points, Settings → Calls, ledger call breakdown, dashboard recent calls — see the frontend CHANGELOG.
  - `POST /calls/web` returns which voice runs (`voice: 'openai' | 'fake'`).
  - Fixed (found by Playwright, each with a regression test): signed files were blocked for the dashboard by the same-origin CORP header and could not seek (now `Cross-Origin-Resource-Policy: cross-origin` + `Range` support); the media socket stayed open after the tester hung up; words said during the AI step's opening line were lost; the transcript notice now names the line a barge-in cut (`interrupted`). Frontend fix from the fresh-clone run: the tester result waits for the saved call.
  - Gap test: `/ws/media` fuzz (single-use tickets, control garbage, wrong frame sizes, oversized control).
  - Playwright: 12 call tests (44 total, green twice); backend logs of the run free of secret headers, `Bearer`, `sk-`, customer words, bot / template texts, names and phones.
  - Sign-off: [PHASE_7_SIGNOFF.md](docs/phases/PHASE_7_SIGNOFF.md) (gap audit, numbers, deviations, TODOs by phase, pending inputs).
  - Tests: 2015 → 2022 (frontend 614 → 666).

- **Phase 7 · Batch 2 (T7.6–T7.9)** — 2026-10-15
  - Flow voice host: published / draft flows run live on calls (say / play / listen / digits / transfer / hang up, TTS cache, type-ahead keys, barge-in, timers, recording notice, max duration), engine `ai_session_end` input, call-mode runs, traces and node stats.
  - Live AI voice sessions: agents alone or as a flow step, live tools and built-ins (`createToolRunner`), knowledge search tool, barge-in truncate, silence prompts, caps, wallet checks, language per turn, fallbacks, latency metrics.
  - Calls API: `/calls/web` (flow version / draft or agent, contact or typed values + test phone, media ticket), list (cursor, filters), active, detail, transcript, events, signed recording link (audited), hangup; OpenAPI.
  - Seed (demo flow + agent calls), `customer-silence.wav` fixture, ADR 0035, `bench:voice` (20 calls: 1.8 % CPU per call, lag p99 15 ms), docs, live OpenAI voice checklist.
  - Fixed: flow calls now end at the flow max duration; a polite end (wallet, shutdown) is kept when the script returns on stop.
  - Tests: 1953 → 2015.

- **Phase 7 · Batch 1 (T7.1–T7.5)** — 2026-10-13
  - Models (Call, CallEvent, TranscriptTurn, TTS cache), FlowRun `callId`, migration 0008, `CALL_LIMITS`, voice env vars with production rules, error codes 41 → 44, audit 68 → 71, `call.*` WS events, `telephony` flag in the call charge.
  - Audio core: PCM16, G.711 μ-law / A-law, resampler, framer, pacer, energy VAD, stereo WAV recorder, WAV / MP3 decode (`mpg123-decoder` 1.0.3, MIT) with a cache.
  - Voice providers: OpenAI Realtime / TTS / transcription behind interfaces, deterministic fakes (chat-backed voice session, fake TTS / STT), TTS cache with single flight.
  - Telephony interface + WebCall provider, `/ws/media` (single-use tickets, protocol, frame limits, close codes), `call:<id>` topic authorisation.
  - Call session manager: lifecycle, Redis registry and limits, wallet hold / extend / settle, recording, transcript and events, WS, graceful shutdown, reaper and retention purge; `npm run dev:call`.
  - Fixed: two simultaneous TTS requests for the same line both synthesised.
  - Tests: 1865 → 1953.

- **Phase 6 · Batch 3 (T6.10–T6.15) — Phase 6 complete** — 2026-10-12
  - Frontend flows list, template picker, import / export, versions, visual builder (all 15 step forms, flow settings / variables, problems, undo / redo, copy / paste, auto-layout, conflict handling), simulator panel, run details and stats overlay — see the frontend CHANGELOG.
  - Agent list rows carry the template key (template picker suggestions).
  - Gap test: another account's audio id in a graph is `audio_missing`, never named, and can't be simulated.
  - Playwright: 11 flow tests (32 total, green twice); backend logs of the run free of secret headers, customer texts and phones.
  - Sign-off: [PHASE_6_SIGNOFF.md](docs/phases/PHASE_6_SIGNOFF.md) (gap audit, numbers, deviations, TODOs by phase, pending inputs).
  - Tests: 1864 → 1865 (frontend 478 → 614).

- **Phase 6 · Batch 2 (T6.6–T6.9)** — 2026-10-12
  - Flow engine: `advance()` interpreter (JSON state, host actions, trace), one handler per node type, keypad menus / digits / speech with retries and keyword or AI intents, loop / visit / auto-step guards, max duration, error exits + flow error handler (hang up or transfer), call-mode trace redaction, node stats (`$inc`), seeded fuzz test.
  - Effects: API nodes through the SSRF guard (`sendGuardedRequest`, flat + server-only templates, sealed secrets), AI agent nodes via `runAgentTurn` (step goal as "Task in this step", `flow_simulator` billing, outcome → exit), AI intent classifier (`flow_intent` billing, fake-provider rule).
  - Simulator API: start from draft (snapshot) / published / version with a contact or manual values + test phone, idempotent inputs, auto timers, transcript, trace, cost; `/flows/:id/stats`. Every Loan recovery branch proven at API level.
  - Seed (published Loan recovery, draft feedback flow, welcome audio), ADR 0034, `bench:flow` (p95 96 µs per `advance`, validate 2.3 ms), README / security / compliance / API docs.
  - Tests: 1780 → 1864.

- **Phase 6 · Batch 1 (T6.1–T6.5)** — 2026-10-10
  - Models (flows with an embedded draft + revision, immutable flow versions, simulator / call runs with a 30-day TTL, node stats, flow audio), migration 0007, `FLOW_LIMITS`, 2 error codes (`FLOW_REVISION_CONFLICT`, `RESOURCE_IN_USE`), 11 audit actions, 2 WS events (`flow.updated`, `flow.published`), ledger kinds `flow_simulator` / `flow_intent`.
  - Flow engine core: strict graph schema with 15 node configs, named exits, palette catalogue, canonical checksum + diff summary, variables (contact / flow / system, coercion, display), conditions, Hinglish + Devanagari keyword intents, validator with 23 issue codes (silent loops via SCC). Phase 5 function templating moved to `core/templating` unchanged.
  - `/flows`: CRUD, revision-checked draft saves with sealed API secrets, validate, publish → immutable versions, restore, duplicate, archive, delete (30-day purge), export without secrets, hardened import with agent / audio remap, 4 templates (Loan recovery, Payment reminder, Feedback survey, Inbound support), catalog, variables.
  - Agents used by a flow can't be deleted (409 with the flows) or purged; agent usage lists them. Dev mock APIs: `/mock/loan-balance`, `/mock/http-status/:code`.
  - `/flow-audio`: WAV / MP3 upload with own header probes (5 MB, 120 s, 200 per account, 20 / h), signed playback URL, rename, in-use delete guard, file purge; `npm run fixtures:audio`.
  - Tests: 1526 → 1780.

- **Phase 5 · Batch 3 (T5.10–T5.15) — Phase 5 complete** — 2026-10-10
  - Frontend agents list, template picker, editor, functions, knowledge pages, playground and superadmin AI — see the frontend CHANGELOG.
  - Playwright: 6 AI tests (21 total, green twice); backend logs of the run free of secrets, messages, persona text and phones.
  - Fixed: empty tool arguments / variables were dropped by MongoDB and crashed the playground UI.
  - Sign-off: [PHASE_5_SIGNOFF.md](docs/phases/PHASE_5_SIGNOFF.md) (gap audit, numbers, deviations, TODOs by phase, pending inputs).
  - Backend tests: 1526.

- **Phase 5 · Batch 2 (T5.6–T5.9)** — 2026-10-09
  - Turn runtime: gates (agent off, wallet empty, spend caps), knowledge retrieval, tool loop with guarded custom functions and simulated built-ins, reply guardrails with one retry, fallbacks, one idempotent charge per turn, per-agent spend counters, redacted tool-call logs.
  - Playground API: sessions from a contact or manual values (+ test phone for functions only), opening line, messages with `clientTurnId` replay, outcomes, reset, 30 / min / user.
  - Superadmin: AI prices on rate cards, `/admin/ai/config`, AI counts in the month summary.
  - Seed (AI agents, "Demo Finance FAQ" knowledge base, mock payments), sample knowledge documents, `bench:retrieval`, ADR 0033, `docs/setup/openai.md`, API / data / security / compliance / cost docs.
  - Fixed: audit meta dropped token-count keys (AI price diffs); knowledge search was diluted by the previous reply.
  - Fixed: a Phase 3 retention test depended on the real clock and started failing on 2026-10-10.
  - Tests: 1475 → 1526.

- **Phase 5 · Batch 1 (T5.1–T5.5)** — 2026-10-09
  - Models (AI agents, knowledge bases / sources / chunks, playground sessions, tool calls, agent usage, dev mock payments), migration 0006, AI env (`AI_PROVIDER`, OpenAI base URL / models, private-host and mock-API switches with production refusals), `AI_LIMITS`, 4 error codes, 10 audit actions, 2 WS events, `ai` queue + worker, AES-256-GCM secret box, AI prices on rate cards and ledger token breakdowns.
  - AI providers: OpenAI REST client (retries, `Retry-After`, timeouts, error mapping) and a deterministic fake provider; token pricing; prepaid + per-agent daily / monthly spend caps in the account timezone.
  - `/agents`: CRUD, search, duplicate, activate / deactivate, 4 Hinglish templates, catalog, variables, compile preview (pure prompt compiler with safety / recovery rules) and usage.
  - Custom functions: sealed write-only secret headers, SSRF-safe executor (DNS checked first, pinned connect, port allow-list, redirects re-checked, 64 KB / time caps), templating, Test button with redacted tool-call log; built-in tools (simulated); dev-only `/mock/payment-status`. Docs: `docs/conventions/security.md`.
  - `/knowledge-bases`: files (PDF / DOCX / TXT / MD, magic-byte checked) and web pages, parsing, chunking, batched embeddings, in-memory vector search with LRU cache, ingest job with progress events and embedding charges, reindex, delete cascade, test search. Dependencies: `mammoth`, `html-to-text`, `unpdf` (now runtime).
  - Tests: 1176 → 1475.

- **Phase 4 · Batch 3 (T4.11–T4.15) — Phase 4 complete** — 2026-10-09
  - `GET /admin/billing/config` (simulator on / off, payment provider) for the superadmin UI.
  - Frontend wallet, Add money, transactions, usage, invoices, billing details, bell, banner and superadmin billing pages; 5 Playwright wallet scenarios (15 total, green twice) — see the frontend CHANGELOG.
  - Sign-off: [PHASE_4_SIGNOFF.md](docs/phases/PHASE_4_SIGNOFF.md) (gap audit, numbers, deviations, TODOs by phase, pending inputs).
  - Backend tests: 1176 (the config endpoint is covered inside the admin billing suite).

- **Phase 4 · Batch 2 (T4.6–T4.10)** — 2026-10-09
  - Payments: `PaymentProvider` interface, Razorpay REST client (timing-safe signatures, 10 s timeout) and a fake provider for dev / tests / E2E (refused in production).
  - Top-ups: `POST /wallet/topups` (Idempotency-Key, ₹100 – ₹5,00,000, 10 / hour, billing profile required, GST on top) → checkout → `verify` or `fake-complete`; list / detail; one transaction marks the order paid, credits the wallet and allocates the invoice number. Orders expire after 24 h.
  - Webhook `POST /webhooks/razorpay`: raw body, HMAC, event-id dedupe, credit / fail / unmatched / mismatch / refund outcomes, superadmin notices; never logs bodies or signatures.
  - GST invoices: `CAV/<FY>/000001` per Indian financial year (no gaps), CGST + SGST or IGST, PDF via pdfkit with bundled Noto Sans fonts (OFL) in the `invoice.render` job, receipt email after the first render, `/invoices` list / detail / 15-minute signed download.
  - Superadmin billing: default and per-account rate cards with history and diff audit, account wallet / ledger, credit limit, adjustments (Idempotency-Key, both-side audit, bell), billing simulator, IST month summary, payments and payment events.
  - Seed: Demo Finance billing profile, ₹1,000 opening credit, simulated calls (held / charged / released), a fake top-up with its invoice — idempotent. `npm run bench:wallet` (1,000 × hold → settle, 20 workers: 0 failures, wallet = Σ ledger).
  - Docs: ADR 0032, `docs/setup/razorpay.md`, README "Wallet & billing", API idempotency usage, GST notes and CA questions in compliance notes.
  - Tests: 1089 → 1176.

- **Phase 4 · Batch 1 (T4.1–T4.5)** — 2026-10-09
  - Models: wallets (one per account, created at signup / migration 0005), insert-only ledger (only `held → released`), rate cards (platform default + history), top-up orders, invoices, invoice counters, payment events, notifications; account billing profile. `shared/money.ts` (micros, bps, paise guard, Indian format, amount in words), GSTIN checksum, GST states.
  - Env: `PAYMENT_PROVIDER` (fake outside production), seller details, SAC, invoice prefix, simulator flag (+ production rules). Catalogue: 2 error codes, `platform.billing.manage`, `wallet.exhausted`, richer `wallet.updated`, 6 audit actions, `billing` queue.
  - Billing engine (the only writer of money): credit, hold / extend / settle / release for calls, prepaid AI / TTS charges, adjustments — conditional updates in transactions, idempotency keys, budgets, month spend in the account timezone, effects after commit. Rate cards + pure pricing (pulse, AI per second, TTS per 1k chars, commission bps, estimates).
  - APIs: `/wallet` (view, settings, rates, estimate, ledger + CSV export, usage), `/billing/profile`, `/billing/states`, `/notifications` (bell).
  - Alerts (low balance / exhausted: bell + email, once per 24 h), stale-hold reaper, daily reconciliation.
  - Fixed: a timing-flaky idempotency test.
  - Tests: 936 → 1089.

- **Phase 3 · Batch 3 (T3.13–T3.18) — Phase 3 complete** — 2026-10-09
  - `PUT /contact-imports/:id/mapping` with only a new `sheet` (empty `columns`) switches the xlsx sheet before mapping.
  - The xlsx sample has a second 2-row sheet ("Old loans") for the sheet picker; CSV / DND samples unchanged.
  - Playwright E2E (frontend repo) covers the sample import "Done when", XLSX, segments + bulk + export, DND roles and agent read-only.
  - Tests for cross-account isolation of export jobs / scopes.
  - Fixed: an import that revives a deleted contact kept wiping its opt-out date and call history; `/auth/refresh` now has its own limit (600 / 15 min per IP — it runs on every page load) instead of the 30 of the brute-forceable auth routes; the global per-IP limit is 1,200 / min (300 locked out an office behind one NAT).
  - Tests: 934 → 936. Phase 3 [sign-off](docs/phases/PHASE_3_SIGNOFF.md).

- **Phase 3 · Batch 2 (T3.7–T3.12)** — 2026-10-09
  - Contact imports: upload `.csv` / `.xlsx` (type + magic bytes, 10 MB, 50,000 rows, 100 columns, zip-bomb guard, Windows-1252 fallback, delimiter detection, sheet choice), suggested mapping (Hinglish headers, type guess), dry-run validation with problem rows + injection-safe error CSV, batched import (resume after crash, cancel, one per account, E11000 retry, stops on suspension), DND uploads, CSV template. ADR 0031.
  - Bulk actions (≤ 1,000 ids or a filter in the background) and CSV exports (scopes, columns, BOM, injection-safe, 24 h, blocked while impersonating).
  - Retention: deleted contacts / lists after 30 days, import files + error reports after 30 days, exports after 24 h.
  - `db:seed` demo contacts; sample sheets (`docs/samples`, `npm run samples:contacts`); `npm run bench:contacts`.
  - Fixed during the checkpoint: import totals after a crash; default list names in the account timezone.
  - Tests: 821 → 934.

- **Phase 3 · Batch 1 (T3.1–T3.6)** — 2026-10-09
  - Models: contacts, lists, custom fields, segments, DND entries, import / export jobs (+ indexes); migration `0004` adds `dnd.manage` (owner / admin); `CONTACT_LIMITS`; `IMPORT_FILE_INVALID`; `contacts` queue + worker; storage and job queue passed to the API router; 3 WS events (docs-sync test); 14 audit actions.
  - Normalisation library: phones (account country, Excel lost digits), Indian number grouping, currency as micros, dates (DD/MM default, Excel serials), Unicode tags — 100 % covered.
  - APIs: custom fields, contacts (CRUD, search any phone format, filters, sort with collation), contact tags, lists (live counts), segments (preview, broken-condition report), do-not-call + opt-out. Conflict errors carry `existingId`.
  - Fixed during the checkpoint: search by a number typed with a leading `0` / `00`; Hindi vowel signs in tags.
  - Tests: 540 → 821.

- **Phase 2 · Batch 3 (T2.13–T2.18)** — 2026-10-08
  - `PATCH /api/v1/auth/me` (profile name / phone) for the frontend Settings page.
  - Refresh rotation: a token rotated < 10 s ago whose successor is unused gets a fresh successor (lost response, e.g. reload mid-refresh) instead of revoking the session; any other replay is still reuse.
  - Timezone validation accepts current IANA names that ICU only knows as aliases (`Asia/Kolkata`), rejects raw offsets.
  - Coverage gate raised to 95 / 80 / 90 / 95 (Phase 2 values rounded down). Flaky email-queue test fixed.
  - Playwright E2E (frontend repo) runs this backend with an isolated `cav_e2e` database.
  - Tests: 520 → 540. Phase 2 [sign-off](docs/phases/PHASE_2_SIGNOFF.md).

- **Phase 2 · Batch 2 (T2.7–T2.12)** — 2026-10-08
  - Account settings API (`/api/v1/account`) with validated timezone, country, language and calling window; merged nested settings.
  - Team: invites (email link, resend, revoke, accept + sign in, invite info), role changes, enable / disable, removal, ownership transfer — owner / self / admin rules, immediate token invalidation.
  - API keys: scoped, `cav_live_` / `cav_test_`, SHA-256 stored, shown once, max 20, `whoami`.
  - Audit log API (cursor, filters, actor names), typed 27-action catalogue = `docs/conventions/audit.md`, daily purge (`maintenance` queue), refresh-reuse audited.
  - Superadmin: accounts list / detail, suspend / enable, 30-minute impersonation (no refresh cookie, sensitive actions blocked), both-side audit.
  - `POST /api/v1/ws/tickets` + auth events (`session.revoked` closes the user's sockets, `user.updated`, `team.changed`, `account.updated`, `account.suspended`, `account.enabled`).
  - Tests: 456 → 520.

- **Phase 2 · Batch 1 (T2.1–T2.6)** — 2026-10-08
  - Tenancy & auth models (accounts, users, roles, refresh tokens, auth codes, API keys, immutable audit log), permission catalogue + 5 system roles, migrations 0002 (platform account) / 0003 (sync roles), `npm run db:seed`, `npm run superadmin:create`.
  - argon2id passwords + policy (1,000 common passwords), HS256 access JWT (`jose`), rotating refresh cookie with reuse detection, email OTP + reset tokens, 7 new auth error codes, `Retry-After` support, stronger log redaction.
  - `authenticate` / permission guards / `apiKeyAuth` / Origin check / tenant helpers + a security test that modules never read `accountId` from the request.
  - Signup + email OTP, login (per-email lockout), refresh, logout, logout-all, me, sessions, forgot / reset / change password; realtime `pushToUser`.
  - Fixes from the checkpoint: no OTP in email subjects (subjects are logged); gitleaks allowlist for the common-password list.
  - Tests: 310 → 456.

- **Phase 1 · Batch 3 (T1.13–T1.16) — Phase 1 complete** — 2026-10-08
  - Email: `EMAIL_DRIVER` (smtp | log; production requires smtp), `SMTP_SECURE`, pooled nodemailer SMTP provider, log provider (masked, never the body), escaped TS templates with text parts, BullMQ `email` queue (5 attempts, SMTP 5xx not retried, 24 h dedupe), shutdown hook `email` (35), Mailpit in docker-compose (1025 / 8025), `npm run email:test`, ADR 0030.
  - API docs: `GET /api/v1/openapi.json` (always on, `servers = APP_URL`, ETag), Swagger UI at `/api/docs` behind `API_DOCS_ENABLED` (off in production by default) with a strict route-level CSP; app version read from package.json (correct under `node dist`); `@scarf/scarf` install script denied.
  - Conventions: client-only error codes, frontend WS client notes (websocket.md §11); CORS exposes `Idempotent-Replayed`.
  - `startServer(options)` injectable; full-server e2e test (requests, WS, email, ordered shutdown); WS per-account limit + max-topics tests; env-docs sync test; coverage gate (90/80/90/90) in CI.
  - Docs: fresh-machine run guide + ports table, Phase 1 sign-off ([PHASE_1_SIGNOFF.md](docs/phases/PHASE_1_SIGNOFF.md)).
  - Fix (found in the checkpoint): `closeAllQueues` bounded to 5 s — after a Redis restart BullMQ `worker.close()` could hang and the shutdown never reached the email / redis / mongo hooks.
  - Tests: 248 → 310.

- **Phase 1 · Batch 2 (T1.7–T1.12)** — 2026-10-08
  - MongoDB: mongoose 9 connection (strictQuery, autoIndex off in production, redacted URI logs), `withTransaction`, index sync in dev/test, `db:sync-indexes`, plugins (base `id` JSON, tenant `accountId`, soft delete incl. aggregate + `withDeleted`), migrations runner with lock + baseline (`db:migrate`, `db:migrate:down`, `db:migrate:status`).
  - Redis + BullMQ: separate app / queue / subscriber connections, queue + worker factory with default job options and graceful close, `system` heartbeat worker, `WORKERS_ENABLED`, Redis-backed rate-limit store shared across instances; CI Redis service.
  - `GET /health` (liveness) and `GET /ready` (Mongo + Redis, 503 when down or shutting down) at the root; OpenAPI regenerated.
  - WebSocket `/ws/events`: single-use Redis tickets (`GETDEL`), close codes 4001/4003/4008/4009/4010, limits, heartbeat, topic subscribe, Redis `ws:fanout` across instances; `npm run ws:dev-ticket`.
  - Idempotency-Key middleware + model (24 h TTL, 422/409, `Idempotent-Replayed`, 5xx not stored) — not mounted on routes yet.
  - Storage: `StorageProvider` with local (HMAC-signed `/files/*key` URLs) and S3 (multipart upload, presigned URLs) drivers.
  - Graceful shutdown order http → ws → queues → redis → mongo; tests share one in-memory replica set.
  - Tests: 139 → 248.

- **Phase 1 · Batch 1 (T1.1–T1.6)** — 2026-10-08
  - Env config: zod schema for every variable, fail-fast startup, names-only errors, production rules (JWT ≥ 32 chars, 32-byte `ENCRYPTION_KEY`, explicit URLs/CORS); new `TRUST_PROXY`, `CLIENT_SSH_KEY_PATH`.
  - Logging: pino + pino-http, `X-Request-Id`, redaction, phone/email masking, no query strings/bodies in logs.
  - Errors: `ERROR_CODES` (test-synced with the doc), `AppError` family, success/error envelopes, error + 404 handlers.
  - Express 5 app (`createApp`), server bootstrap, ordered graceful shutdown with 15 s timeout, `GET /api/v1/system/info`.
  - Validation: `validate` / typed `handle()` (results on `req.valid`), shared schemas (ObjectId, pagination, cursor, sort allowlist, E.164 phone, money micros, strict query).
  - Security: helmet, CORS allowlist, body limits (JSON 1 MB / form 100 KB), rate limiting (draft-6 headers, 429 envelope), `trust proxy`.
  - Tests: 13 → 139.

- **Phase 0 · Batch 1 (T0.1–T0.10)** — 2026-10-08
  - Repo hygiene: `.gitignore`, `.gitattributes`, `.editorconfig`, PR template; branches `main` → `dev` → `feature/phase-0-setup` (both repos).
  - Docs home in `docs/` (plans, phases, prompts, ADRs, conventions, setup, client, PoC/cost/compliance placeholders); task tracker; task prompt template; Definition of Done.
  - 28 Architecture Decision Records (`docs/adr/`).
  - Backend scaffold: Node 24 + TypeScript 6 (strict, NodeNext/CommonJS), module-based folder structure, `tsx` dev runner.
  - Frontend scaffold (separate repo): Vite 8 + React 19 + MUI 9 + React Router 8 + React Query + notistack.
  - Tooling (both repos): ESLint 9 (type-aware) + Prettier + Husky + lint-staged + commitlint.
  - Tests: Vitest (backend unit + MongoDB replica-set transaction smoke test via mongodb-memory-server; frontend RTL page tests).
  - Local infra: Docker Compose with MongoDB 8.2 single-node replica set (27018) and Redis 7.4 (6380).
  - `.env.example` (both repos) and secrets policy.

- **Phase 0 · Batch 2 (T0.11–T0.14)** — 2026-10-08
  - Conventions: API (envelopes, pagination, idempotency, headers), error code catalogue, WebSocket (single-use tickets, event catalogue, media protocol), data (tenancy, soft delete, PII inventory), code style.
  - OpenAPI 3.1 generated from zod schemas (`npm run gen:openapi`, `openapi:check`); frontend types generated with `openapi-typescript` (`npm run gen:api`) — ADR 0029.
  - Core data model draft with Mermaid ERDs (`docs/conventions/data-model.md`).
  - GitHub Actions CI (verify, gitleaks secrets scan, npm audit, commitlint), Dependabot, `.gitleaks.toml`, GitHub settings guide.

- **Phase 0 · Batch 3 (T0.15–T0.17)** — 2026-10-08
  - Voice AI PoC tooling (`poc/voice-ai`): OpenAI Realtime client (verified GA API, PCM 24 kHz + G.711 μ-law), 14 automated scenarios with auto-checks, real-time TTS customer, latency/cost metering with `POC_MAX_USD` cap, browser test mode, TTS check, report generator, 28 unit tests. **Live runs pending — no OpenAI key; OpenAI spend so far: $0.**
  - Local SIP lab (`poc/sip-lab`): Asterisk 20 + ARI + ExternalMedia, SIPp caller — end-to-end pass (142 RTP packets, DTMF 5/7); Asterisk recommended for Phase 13 (ADR 0022 note).
  - Per-minute cost model draft (`docs/cost/cost-model.md`, `poc/cost-model/calc.mjs`) — AI and telephony inputs still estimates.

- **Phase 0 · Batch 4 (T0.18–T0.20)** — 2026-10-08
  - Compliance research notes (TRAI 140/1600 series, RBI recovery 08:00–19:00 drafts, DPDP Rules 2025 timeline, recording / AI disclosure) + client legal questions.
  - Read-only client server audit script (`npm run server:audit`) + template — **blocked: SSH key not available**.
  - Phase 0 sign-off (`docs/phases/PHASE_0_SIGNOFF.md`), build-plan decisions table, updated risk register, Phase 1 detailed plan.
- **Phase 0 complete** (release `v0.0.1` to be tagged after merge). Pending inputs: OpenAI key (PoC live runs), client SSH key (server audit), client answers (SIP, DB, domain, telephony rate).

### Changed

- Plan updates: Node 20 → 24 LTS (Node 20 EOL), MongoDB 8.0 → 8.2 (8.0 fails on Linux kernel ≥ 6.19), ports → 5100/3100/27018/6380, React 18 → 19, ESLint 10 → 9 (plugin peer compatibility), TypeScript 7 → 6.0 (typescript-eslint support); `openapi-typescript` runs on TS 6 via npm `overrides` (ADR 0029); lint-staged skips ESLint-ignored files (`--no-warn-ignored`).

## Phase 19 continuation (candidate)

- Three campaign types; WhatsApp flow/agent campaigns and consent-aware execution.
- Shared per-number 18/75 pacing, conservative legacy classification and inbox priority.
- Message recurrence, durable media/location, accurate estimates, live reports and ledger totals.
- Number-scoped template management/approval, shared-WABA lists and media ownership checks.
- Explicit SIP caller selection, restart tracking recovery and separate signup limiter store.
- Additive migrations 0023/0024 and durable header cleanup during account purge.
