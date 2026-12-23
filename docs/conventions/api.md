# API Conventions

How every HTTP endpoint of the Cell AI Voicebot API is shaped. The dashboard, the public API and the generated frontend types ([ADR 0029](../adr/0029-shared-api-types-via-openapi.md)) all depend on these rules.

Related: [ADR 0024 — API versioning & style](../adr/0024-api-versioning-and-style.md) · [ADR 0015 — Naming](../adr/0015-naming-conventions.md) · [ADR 0016 — Money](../adr/0016-money-representation.md) · [ADR 0018 — Phone numbers](../adr/0018-phone-numbers.md) · [Error codes](error-codes.md) · [Data conventions](data.md)

---

## 1. Base path & resource naming

1. Every endpoint lives under **`/api/v1`**.
2. Resources are **plural, kebab-case** nouns: `/api/v1/ai-agents`, `/api/v1/contact-lists`, `/api/v1/campaigns`.
3. Nesting goes **at most one level** deep and only for strict ownership: `/api/v1/campaigns/:id/contacts`.
4. IDs are 24-character MongoDB ObjectId strings.

```
✅ GET /api/v1/contact-lists/66f1c2…/contacts
❌ GET /api/v1/contactLists/66f1c2…/contacts/66f1…/calls   (camelCase + two levels)
```

## 2. Methods

| Method   | Use                                                    |
| -------- | ------------------------------------------------------ |
| `GET`    | List or read one resource. Never changes state.        |
| `POST`   | Create a resource **or** run an action.                |
| `PATCH`  | Partial update (send only changed fields).             |
| `PUT`    | Full replace — avoid; use `PATCH`.                     |
| `DELETE` | Delete (soft delete where [data.md](data.md) says so). |

**Actions** are `POST` on a sub-path verb:

```
POST /api/v1/campaigns/:id/pause
POST /api/v1/campaigns/:id/resume
POST /api/v1/campaigns/:id/cancel
POST /api/v1/calls/:id/hangup
```

## 3. Success envelope

```json
{ "success": true, "data": { "id": "66f1…", "name": "Loan reminder" } }
```

Lists return an array in `data` and pagination in `meta`:

```json
{
  "success": true,
  "data": [{ "id": "66f1…" }],
  "meta": { "page": 1, "limit": 20, "total": 134, "totalPages": 7 }
}
```

- `201 Created` on create — body contains the created resource.
- `204 No Content` on delete — no body.

## 4. Error envelope

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Some fields are invalid.",
    "details": [{ "path": "phone", "message": "Must be an E.164 number" }],
    "requestId": "req_8f2c…"
  }
}
```

- `code` comes from the [error code catalogue](error-codes.md) — `DOMAIN_REASON`, UPPER_SNAKE_CASE.
- `message` is safe to show a user: no stack traces, no internal names, no SQL/Mongo errors.
- `details` is optional; used for field-level validation errors (`path` uses dot notation: `variables.amount`).
- On `409 CONFLICT_DUPLICATE` a detail may carry `existingId` — the id of the record that already exists (e.g. the contact with that phone), so the UI can link to it.
- `requestId` always matches the `X-Request-Id` response header.

## 5. HTTP status codes

| Status | When                                                                        | Example code                                       |
| ------ | --------------------------------------------------------------------------- | -------------------------------------------------- |
| 200    | Successful read / update / action                                           | —                                                  |
| 201    | Resource created                                                            | —                                                  |
| 204    | Deleted, nothing to return                                                  | —                                                  |
| 400    | Body is not valid JSON / malformed request                                  | `REQUEST_MALFORMED`                                |
| 401    | Missing, invalid or expired authentication                                  | `AUTH_UNAUTHENTICATED`, `AUTH_TOKEN_EXPIRED`       |
| 403    | Authenticated but not allowed                                               | `AUTH_FORBIDDEN`                                   |
| 404    | Resource does not exist **in this account**                                 | `RESOURCE_NOT_FOUND`                               |
| 409    | Conflict: duplicate, invalid state transition, idempotent request in flight | `CONFLICT_DUPLICATE`, `CONFLICT_INVALID_STATE`     |
| 413    | Upload too large                                                            | `PAYLOAD_TOO_LARGE`                                |
| 415    | Wrong file / content type                                                   | `UNSUPPORTED_MEDIA_TYPE`                           |
| 422    | Well-formed but fails validation or business rules                          | `VALIDATION_FAILED`, `WALLET_INSUFFICIENT_BALANCE` |
| 429    | Rate limited                                                                | `RATE_LIMITED`                                     |
| 500    | Unexpected server error                                                     | `INTERNAL_ERROR`                                   |
| 502    | Upstream provider (telephony / AI) returned an error                        | `PROVIDER_ERROR`                                   |
| 503    | A dependency is down (DB, Redis, provider unreachable)                      | `PROVIDER_UNAVAILABLE`, `AI_UNAVAILABLE`           |

Rule: a resource that belongs to **another account** returns **404**, never 403 — we do not reveal that it exists.

## 6. Pagination

**Offset pagination** (default — admin lists, small/medium collections):

```
GET /api/v1/contacts?page=2&limit=50
→ meta: { "page": 2, "limit": 50, "total": 1342, "totalPages": 27 }
```

- `page` starts at 1. `limit` default 20, max 100 (larger → 422).

**Cursor pagination** (high-volume, append-only data: calls, call events, ledger entries, transcript turns):

```
GET /api/v1/calls?limit=50&cursor=eyJjcmVhdGVkQXQiOi…
→ meta: { "nextCursor": "eyJj…", "hasMore": true }
```

- The cursor is an opaque base64url string encoding `{ createdAt, _id }` of the last item. Clients never build cursors themselves.
- `nextCursor` is `null` when `hasMore` is `false`.

## 7. Sorting

- `?sort=-createdAt,name` — comma-separated, `-` prefix = descending.
- Each endpoint has an **allowlist** of sortable fields; an unknown field → `422 VALIDATION_FAILED`.
- Default sort: `-createdAt`.

## 8. Filtering & search

- Plain query params for exact filters: `?status=running&listId=66f1…`.
- Multiple values: comma-separated → `?status=failed,busy`.
- Date ranges: `createdFrom` / `createdTo` (ISO 8601, inclusive start, exclusive end).
- Free-text search: `?q=bansal`.
- Unknown query params → `422` (silently ignoring them hides client bugs).

## 9. Data formats

| Kind          | Format                                                                           | Example                                                         |
| ------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Field names   | camelCase                                                                        | `phoneE164`, `createdAt`                                        |
| Dates / times | ISO 8601 UTC with `Z`                                                            | `2026-10-08T06:30:00.000Z`                                      |
| Money         | Integer micro-units + currency ([ADR 0016](../adr/0016-money-representation.md)) | `{ "balanceMicros": 5500000000, "currency": "INR" }` (= ₹5,500) |
| Percentages   | Integer basis points (`*Bps`, 1 % = 100)                                         | `{ "commissionBps": 1000 }` (= 10 %)                            |
| Phone numbers | E.164                                                                            | `+919876543210`                                                 |
| Booleans      | JSON booleans                                                                    | `true` — never `"true"`                                         |
| Enum values   | **lower_snake_case** strings                                                     | `no_answer`, `promise_to_pay`                                   |
| IDs           | ObjectId hex strings                                                             | `66f1c2a9e4b0c1d2e3f4a5b6`                                      |

**Absent vs `null`:** an absent field means "not set / unchanged" (in `PATCH`); `null` means "explicitly cleared".

## 10. Headers

| Header                                                      | Direction | Rule                                                                                                           |
| ----------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| `Authorization: Bearer <accessToken>`                       | request   | Dashboard API auth ([ADR 0009](../adr/0009-auth-tokens.md))                                                    |
| `X-API-Key: <key>`                                          | request   | Public API auth (scoped API keys)                                                                              |
| `X-Request-Id`                                              | both      | Client may send one (UUID/ULID); otherwise the server generates it. Always echoed in the response and in logs. |
| `Idempotency-Key`                                           | request   | **Required** on `POST` that costs money or has external side effects (trigger call, start campaign, top-up).   |
| `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` | response  | On rate-limited routes.                                                                                        |
| `Retry-After`                                               | response  | On `429` (seconds).                                                                                            |

### Idempotency-Key rules

- Stored for **24 hours** per account (`idempotencyKeys` collection, TTL index).
- Same key + same request body → the stored response is **replayed** (same status and body).
- Same key + **different** body → `422 IDEMPOTENCY_KEY_REUSED`.
- Same key while the first request is still running → `409 IDEMPOTENCY_IN_PROGRESS`.

### Implementation (Phase 1)

- Middleware `idempotency({ scope, required })` in `src/shared/middlewares/idempotency.ts`, records in `idempotencyKeys` (unique `{ accountId, key }`, TTL index on `expiresAt`).
- The request fingerprint is `sha256(method + path + key-order-independent JSON body)`.
- The result is stored **before** the response is sent, so an immediate retry always sees it. Replays carry **`Idempotent-Replayed: true`**.
- 4xx responses are stored and replayed; 5xx responses are not stored (the record is deleted, so the client can retry).
- Mounted per route from Phase 4 / 8 (trigger call, start campaign, top-up) with `idempotency({ scope: accountScope })` — `accountScope` (`src/shared/auth/tenant.ts`) returns the authenticated `accountId` (Phase 2).
- Mounted today (Phase 4): `POST /wallet/topups` (scope = the caller's account) and `POST /admin/accounts/:id/wallet/adjustments` (scope = the superadmin's platform account; the target account is part of the hashed path, so one key never replays against another account). Phase 8: `POST /campaigns/:id/start` and `POST /calls` (single "Call now") — both **required**, scope = the caller's account.
- **AI playground turns** (Phase 5) don't use the header: `POST /agents/:id/playground/sessions/:sid/messages { text, clientTurnId }` carries a client-generated UUID per message. Repeating it returns the stored reply (`replay: true`) with no second model call and no second charge; the ledger key is `aiturn:<sessionId>:<clientTurnId>`. Knowledge ingest charges use `kbingest:<sourceId>:<version>`.
- Separate from the HTTP key, every billing-engine operation has its own **unique ledger idempotency key** (`topup:<orderId>`, `settle:<holdId>`, `adjust:<accountId>:<key>`, …), so a retried job or webhook can never move money twice even after the 24 h HTTP record expired ([ADR 0032](../adr/0032-wallet-billing-payments.md)).

## 11. File uploads

- `multipart/form-data`, file field name **`file`** (extra fields as normal form fields).
- Both the MIME type **and** the file extension are checked.

| Upload                  | Allowed                        | Max size                    |
| ----------------------- | ------------------------------ | --------------------------- |
| Contacts import         | `.csv`, `.xlsx`                | 10 MB                       |
| Audio prompt            | `.mp3`, `.wav`                 | 5 MB, ≤ 120 s               |
| Knowledge-base document | `.pdf`, `.docx`, `.txt`, `.md` | 10 MB each, 1–5 per request |

Too large → `413 PAYLOAD_TOO_LARGE`; wrong type → `415 UNSUPPORTED_MEDIA_TYPE`.

The file's **magic bytes** must match too (an `.xlsx` is a ZIP: `PK\x03\x04`; a CSV must not be a ZIP or contain NUL bytes), so a renamed file is rejected with 415.

**Knowledge documents** (Phase 5, [ADR 0033](../adr/0033-ai-agents-knowledge-tools.md)): `POST /knowledge-bases/:id/sources/files`, multipart field **`files`** (repeat it, 1–5 files). PDF must start with `%PDF-`; DOCX must be a ZIP containing `word/document.xml`; TXT / MD must not be a ZIP or contain NUL bytes (UTF-8 with or without BOM, else Windows-1252). More than 5 files → 422; ≤ 25 sources per base and ≤ 10 bases per account → `422 KNOWLEDGE_LIMIT_REACHED`; 20 adds / hour / account. Files are processed in the background (`202`, progress over WS `kb.source.updated`).

**Flow audio** (Phase 6): `POST /flow-audio`, multipart field **`file`** (one file) + optional `name`. The name must end in `.wav` / `.mp3` and the content must be a real WAV (PCM, A-law or μ-law, 8–48 kHz, mono / stereo) or MPEG Layer III file — probed from the bytes (RIFF / frame headers), so a renamed file is 415. Longer than 120 s → 422; ≤ 200 files per account; 20 uploads / hour / account. Playback through `GET /flow-audio/:id/url` (signed, 10 min).

**Write-only secrets** (Phase 5): agent function headers marked `secret` are never returned — responses show `{ secret: true, value: null, valueHint: '••••1234' }`. To keep a stored secret on `PATCH`, send the header with `value: null`; a new string replaces it.

**Contact imports** (Phase 3, [ADR 0031](../adr/0031-contact-import-pipeline.md)):

- CSV MIME types accepted: `text/csv`, `application/csv`, `text/plain`, `application/vnd.ms-excel` (browsers send it for `.csv`), `application/octet-stream`; XLSX: the OpenXML type, `application/zip`, `application/octet-stream`. Old `.xls` → 415 with "save as .xlsx".
- At most **50,000 data rows** and **100 columns**; row 1 is the header. An `.xlsx` that would unpack to more than 100 MB (zip bomb) is rejected without unpacking. These problems answer `422 IMPORT_FILE_INVALID` with `details: [{ path: 'file', message: '<reason>' }]` (`unreadable`, `not_csv`, `empty_file`, `no_header`, `too_many_rows`, `too_many_columns`, `unsafe_file`, `sheet_not_found`).
- `.xlsx` with several sheets: the first sheet is used until the mapping step picks another (`PUT /contact-imports/:id/mapping { sheet }`).
- CSV: UTF-8 with or without BOM; other bytes are read as Windows-1252 (warning `encoding_fallback`); `,` `;` tab `|` separators are detected from the header line.

## 12. Dashboard API vs public API

Both use the **same `/api/v1/...` paths, services and envelopes** (ADR 0045 — "one API, two auths"). Only authentication differs:

- Dashboard: `Authorization: Bearer <accessToken>` + role permissions.
- Public API: `X-API-Key: cav_live_…` + key **scopes**. A route opens to keys with `access({ permission, scope })` (`src/shared/middlewares/access.ts`) inside a router that runs `authenticate({ apiKeys: true })`; every other route stays session-only (`requirePermission` always refuses keys). A request with both headers is treated as a session. Routes open to keys carry the OpenAPI tag **`Public API`** and both security schemes.
- API keys (Phase 2, extended in Phase 15): created by owners / admins (`apikeys.manage`), format `cav_live_` (production) / `cav_test_` + 32 base62 characters, stored as SHA-256, the full key is returned **once** (`Cache-Control: no-store`), max 20 active per account. `GET /api/v1/api-keys/whoami` checks a key. `PATCH /api/v1/api-keys/:id` changes name, scopes, IP allowlist and expiry (audit `apikey.updated`); `GET /api/v1/api-keys/scopes` lists the catalogue; `GET /api/v1/api-keys/:id/requests` pages the request log.

**Scopes** (`src/modules/api-keys/scopes.ts`, 13):

| Group     | Scope                  | Opens                                                                                                                                          |
| --------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Calls     | `calls:read`           | `GET /calls` (incl. `direction=inbound`, `missed=open`), `/calls/:id`, `/calls/:id/transcript`, `/calls/:id/insights`, `/calls/:id/after-call` |
| Calls     | `calls:write`          | `POST /calls` (one call to a contact; `variables`, `externalRef`)                                                                              |
| Calls     | `whatsapp-calls:write` | `POST /whatsapp/calls` (AI calls only — `mode: 'ai'`)                                                                                          |
| Contacts  | `contacts:read`        | `GET /contacts`, `/contacts/:id`                                                                                                               |
| Contacts  | `contacts:write`       | `POST /contacts` (`?upsert=phone\|externalId`), `PATCH /contacts/:id`, `POST /contacts/bulk-upsert`                                            |
| Campaigns | `campaigns:read`       | `GET /campaigns`, `/campaigns/:id`, `/campaigns/:id/contacts`, `/campaigns/:id/runs`                                                           |
| Campaigns | `campaigns:write`      | `POST /campaigns`, `/campaigns/:id/start\|pause\|resume\|cancel`                                                                               |
| WhatsApp  | `messages:read`        | `GET /messages/:id`                                                                                                                            |
| WhatsApp  | `messages:write`       | `POST /messages/template`, `POST /messages/text`                                                                                               |
| WhatsApp  | `templates:read`       | `GET /whatsapp/templates` (approved only for keys)                                                                                             |
| WhatsApp  | `templates:write`      | `POST /whatsapp/templates`, `GET/PATCH/DELETE /whatsapp/templates/{id}`, `/{id}/submit`, `/{id}/media`, `/{id}/variables`                      |
| Reports   | `reports:read`         | `GET /reports/:tab`                                                                                                                            |
| Reports   | `exports:write`        | `POST /exports/calls\|messages\|report`, `GET /exports/:id` (never phone numbers)                                                              |
| Webhooks  | `webhooks:manage`      | `/webhook-endpoints/*`, `POST /webhook-deliveries/:id/replay`                                                                                  |

Inside the services a key acts with the permissions its scopes imply (`SCOPE_PERMISSIONS`, e.g. `calls:write` → `calls.trigger` + `flows.read` + `agents.read`); keys never get `contacts.export`. Records a key creates name the **key's creator** where a user is stored (`createdBy`, `startedBy`); the audit actor is `{ type: 'api_key', id }`. Missing scope → 403 `AUTH_FORBIDDEN` with `details: [{ path: 'scope', message: '<scope> is required' }]`.

**Key checks** (`src/shared/middlewares/api-key-auth.ts`, cached in-process ≤ 30 s — a revoke / edit drops the entry at once on that instance, other instances within 30 s):

- revoked / unknown → 401 `AUTH_UNAUTHENTICATED`; past `expiresAt` → 401 `API_KEY_EXPIRED`;
- `ipAllowlist` (≤ 20 IPs / CIDR ranges, IPv4 + IPv6, empty = any) against `req.ip` — `X-Forwarded-For` counts only through `TRUST_PROXY` → 403 `API_KEY_IP_DENIED`;
- suspended account → reads only (403 `AUTH_ACCOUNT_SUSPENDED` on writes).

**Per-key limits** (`publicApiGate`, `src/modules/public-api/key-limits.ts`, Redis `rl:key:<id>:r|w`): 600 reads and 60 writes a minute per key, `RateLimit-*` headers, 429 `RATE_LIMITED` + `Retry-After`. Dashboard sessions keep the global per-IP limiter only. Calls and messages are further limited by the dial / send limits and the wallet.

**Request log** (`apiRequestLogs`, TTL 7 days): one row per key request after the response — method, route **template** (`/api/v1/calls/:id`), status, ms, request id. Never ids, query values, bodies or the key. Usage counters per key and UTC day (last 7 days) are flushed at most once per key every 10 s; the dashboard shows requests in the last 24 h (log) and 7 days (counters).

**`externalRef`** (≤ 100 chars) on calls and messages: the caller's own id, accepted by `POST /calls` / message sends, echoed in views and webhooks, filter `GET /calls?externalRef=`. Contacts keep `externalId` (unique per account).

### 12a. Public send + trigger routes (Phase 15)

Same services as the dashboard; every create accepts `Idempotency-Key` (24 h replay, `Idempotent-Replayed: true`).

| Route                                     | Body                                                                                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /contacts?upsert=phone\|externalId` | contact body (`phone`, `name`, `externalId`, `variables`, `tags`, `listIds`, `consent`)            | 201 created / 200 updated; a concurrent upsert of the same phone becomes an update (unique index). Without `?upsert` a duplicate stays 409. Opt-out / DND are **never cleared** through the API (§7 #7 — the body has no such fields; `consent` is stored as given). Contacts created by a key get `source.type: 'api'`.                                                                                                                        |
| `POST /contacts/bulk-upsert`              | `{ upsert: 'phone' \| 'externalId', rows: [≤ 1,000] }`                                             | Row by row; `{ created, updated, failed, results: [{ index, status, id?, error? }] }`; one bad row never stops the others.                                                                                                                                                                                                                                                                                                                      |
| `POST /calls`                             | `{ contactId, flowId \| agentId, version?, variables?, externalRef? }`                             | `variables` (≤ 50, string \| number): flow variables (flows) or values the agent uses (agents) — any other key → 422 `variables.<key>`. `Idempotency-Key` required (as before). The call's `startedBy` is the key creator.                                                                                                                                                                                                                      |
| `POST /whatsapp/calls`                    | `{ channelId, contactId, mode: 'ai', program: { kind, id } }`                                      | Keys start AI calls only (`mode: 'human'` → 422); permission must already be granted (409 `WHATSAPP_CALL_PERMISSION_MISSING`).                                                                                                                                                                                                                                                                                                                  |
| `POST /messages/template`                 | `{ to \| contactId, channelId?, template: { name, language }, variables?, header?, externalRef? }` | Creates the contact (by phone) + chat if needed, then the inbox template send (approved template, marketing limit, opt-out / DND → 409 `TEMPLATE_MARKETING_BLOCKED`, wallet hold → 422 `WALLET_INSUFFICIENT_BALANCE`). `channelId` is needed only when the account has more than one number. `Idempotency-Key` **required**; the same key gives the same message. Media headers need an upload (dashboard only for now); location headers work. |
| `POST /messages/text`                     | `{ to \| contactId, channelId?, text, externalRef? }`                                              | Inside the 24-hour window only — else 409 `WHATSAPP_WINDOW_CLOSED` (send a template).                                                                                                                                                                                                                                                                                                                                                           |
| `GET /messages/:id`                       | —                                                                                                  | `{ id, conversationId, contactId, channelId, direction, type, origin, status, statusHistory, error, charge, template, externalRef, at }` — never texts, phones or media.                                                                                                                                                                                                                                                                        |
| `GET /whatsapp/templates`                 | —                                                                                                  | Keys see `APPROVED` templates only (their filters can't widen it); the dashboard keeps its filters.                                                                                                                                                                                                                                                                                                                                             |

Messages sent with a key have `origin: 'api'`; a person using `/messages/*` sends as `agent`.

### 12b. Public docs (Phase 15)

`GET /api/v1/openapi.public.json` holds only the routes tagged `Public API`, the schemas they reach and the guides (`docs/api/*.md`, copied by `npm run gen:guides`). `/api/docs` is always served: with `API_DOCS_ENABLED` it also offers the full spec; in production it shows the public one. A new public route needs `access({ permission, scope })` **and** the tag; `tests/security/phase15-routes.test.ts` covers isolation and the scope × route matrix.

## 13. Tenant scoping (security rule)

- Implementation (Phase 2): `tenantFilter(req)` / `findOwnedOr404(Model, id, req)` in `src/shared/auth/tenant.ts`; `tests/security/tenant-scope.test.ts` fails if any module reads `body|query|params.accountId`. A document of another account answers **404**, never 403.

- `accountId` is **never** read from the request body, query or path. It always comes from the authenticated context (user session or API key).
- Every database query is scoped by `accountId` ([data.md](data.md)).

```ts
// ✅
const contact = await Contact.findOne({ _id: id, accountId: ctx.accountId });
// ❌ trusts the client
const contact = await Contact.findOne({ _id: id, accountId: req.body.accountId });
```

## 14. Outbound webhooks (Phase 15, ADR 0046)

- Endpoints: `/api/v1/webhook-endpoints` (`integrations.manage` / key scope `webhooks:manage`): list, create (≤ 10 per account → 422 `WEBHOOK_ENDPOINT_LIMIT`; the secret `whsec_…` is returned once), get, patch (`url`, `description`, `events`, `includePersonalData`, `active: false` pauses), delete, `POST /:id/test { type }`, `POST /:id/rotate-secret` (new secret once; the old one keeps signing 24 h), `POST /:id/enable`, `GET /:id/deliveries` (status, type, from / to, cursor); `POST /api/v1/webhook-deliveries/:id/replay`.
- URLs: https only in production; private / local / metadata addresses, credentials in the URL and unresolvable names → 422 `WEBHOOK_URL_BLOCKED` — checked at save **and** at every delivery (DNS re-resolved, every address checked, the pinned address dialed). No redirects.
- `POST` with JSON body `{ "id": "evt_<ulid>", "type": "call.completed", "apiVersion": "2026-10", "createdAt": "…", "accountId": "…", "data": { … } }`; personal fields (`phone`, `name`, `summary`, `text`) only with `includePersonalData`.
- Headers: `Content-Type: application/json`, `User-Agent: NotifyNow-Webhooks/1.0`, `X-Webhook-Id`, `X-Webhook-Timestamp` (unix seconds), `X-Webhook-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>[, v1=<previous secret's>]`.
- Receivers reject timestamps older than 5 minutes and de-duplicate on `id` (at-least-once, unordered).
- Retries: 1 min, 5 min, 30 min, 2 h, 12 h, then `gave_up`; 5 given up in a row or 24 h failing → the endpoint is disabled, owners / admins get a notification + e-mail. 10 s timeout, payload ≤ 64 KB, the answer's first 1 KB (text only) is kept 30 days.
- Guide for receivers: [docs/api/webhooks.md](../api/webhooks.md).

## 14a. Call flows (Phase 6)

- **Optimistic revision:** every flow has a `revision`. `PUT /flows/:id/draft { revision, graph }`, `POST /flows/:id/publish { revision }` and `POST …/versions/:n/restore { revision }` succeed only with the current one; otherwise **409 `FLOW_REVISION_CONFLICT`** with `details` `revision` (current), `updatedBy` (name) and `updatedAt`. Renames (`PATCH`) don't need or bump it.
- **Structural vs semantic:** a draft save refuses only a broken graph shape (422 `VALIDATION_FAILED` at `graph.<path>`, 413 over 512 KB). Incomplete or wrong node settings are saved and returned as `issues[]` (`{ severity, code, message, nodeId?, edgeId?, field? }`) — the same list `POST /flows/:id/validate` returns.
- **Publish:** errors block it with **422 `FLOW_INVALID`** whose `details` are the issues (`path`, `message`, `issue`, `severity`, `nodeId`, `edgeId`); warnings don't. Publishing an unchanged draft is 409 `CONFLICT_INVALID_STATE`. Versions are immutable.
- **Secrets:** API request headers with `secret: true` are sealed at save; responses show only `valueHint` (`••••1234`). Send `value: null` to keep the stored value. Exports never contain secret values (`secret_removed:<node>.<header>` warning on import).
- **Export / import:** `GET /flows/:id/export?version=draft|<n>` downloads `{ format: "cell-ai-flow", schemaVersion: 1, name, description, graph, refs: { agents, audios } }` (attachment, no envelope). `POST /flows/import { file, name? }` always creates a new flow; agents / audio are mapped by id (same account) or name, else cleared with `agent_unmapped:<node>` / `audio_unmapped:<node>` warnings. Files with `__proto__` / `constructor` / `prototype` keys are refused.
- **Simulator:** `POST /flows/:id/simulations { version: draft | published | <n>, contactId? | variables? + testPhone? }` starts a text run (a draft with errors → 422 `FLOW_INVALID`; draft runs keep a snapshot of the graph). `POST …/simulations/:runId/inputs { clientInputId (uuid), kind: dtmf | speech | no_input | transfer_result | hangup, value? }` — idempotent by `clientInputId` (a replay returns the same `added` rows with `replay: true`, no second AI charge); 422 when the run waits for another kind (`details[0].message` "Waiting for dtmf"), 409 when it ended or another input won the race. `wait` nodes are skipped. 60 starts + inputs / min / user. Runs expire after 30 days.
- **In use:** deleting an agent used by a flow's draft or published version (or audio, or a flow used by campaigns from Phase 8) is **409 `RESOURCE_IN_USE`**; `details[]` list the users (`message` = name, `id`).

## 14b. Calls (Phase 7)

- **Start a browser test call:** `POST /calls/web { flowId + version? (published default | draft | n) | agentId, contactId? | variables? + testPhone? }` → **201** `{ call, mediaTicket, expiresAt, wsPath: "/ws/media", textInput }`. Needs `calls.trigger` plus `flows.read` (flow) or `agents.read` (agent); blocked while impersonating; 10 / min / user. Errors: 422 `FLOW_INVALID` (draft with errors), 409 `CONFLICT_INVALID_STATE` (nothing published), 422 `VALIDATION_FAILED` at `agentId` (agent switched off) or `variables.<name>`, 422 `WALLET_INSUFFICIENT_BALANCE` (no call is left behind), 429 `CALL_LIMIT_REACHED` (3 live per account), 503 `CALL_CAPACITY` (this server is full).
- **Media:** open `wss://<host>/ws/media?ticket=<mediaTicket>` within 60 s ([websocket.md §8](websocket.md)); an unconnected call is canceled after 75 s and its hold released.
- **History:** `GET /calls` uses cursor pagination (§6) with `status` (comma list), `flowId`, `agentId`, `contactId`, `isTest`, `from` / `to` (ISO date-times), `q` (contact name). `GET /calls/active` lists live calls; `/calls/:id`, `/:id/transcript` (final turns in order), `/:id/events` (no texts, digits or phones). Call views never include the test phone, the wallet hold or the recording key.
- **Recording:** `GET /calls/:id/recording` → `{ url, expiresAt, durationSec }` (5 minutes, `calls.listen`, audited, 404 when there is none).
- **Hang up:** `POST /calls/:id/hangup` ends a live call running on this server (`calls.trigger`, audited) → the ended call; **409 `CALL_NOT_ACTIVE`** when it is not live here.

## 14c. WhatsApp (Phase 9)

- **Off:** with `WHATSAPP_ENABLED=false` every `/whatsapp/*` route answers **503 `WHATSAPP_NOT_CONFIGURED`**; the Meta-facing routes don't exist (404).
- **Config:** `GET /whatsapp/config` (any signed-in user) → `{ enabled, provider, appId, configId, graphVersion }` — `appId` / `configId` only with the real provider; never secrets.
- **Numbers:** `GET /whatsapp/channels` (`whatsapp.read`) → `{ items, counts, limit }`; `GET /whatsapp/channels/:id` adds ids, Meta statuses, `events24h` and the history. Another account's id → 404.
- **Connect:** `POST /whatsapp/channels/embedded-signup { code, mode, sessionInfo? }` (`whatsapp.manage`, never while impersonating, 10 / hour / account) → `{ channel, outcome: connected | action_needed | needs_reconnect, reconnected }`. Errors: 422 `WHATSAPP_SIGNUP_FAILED` (`details[0]` = `{ path: 'step', message: exchange | verify | waba | phone }`), 409 `WHATSAPP_NUMBER_IN_USE`, 409 `WHATSAPP_CHANNEL_LIMIT`, 409 `CONFLICT_INVALID_STATE` (the number is being connected right now), 502 `META_API_ERROR` (`details[0]`: `metaCode`, `metaSubcode`, `fbtraceId`). Browser ids are hints, checked against the token.
- **Actions** (`whatsapp.manage`): `PATCH /:id { label }`, `POST /:id/sync` (1 / min / number → 429), `/:id/retry-setup` (409 unless `action_needed`), `/:id/register { pin }` (409 unless a PIN is needed; wrong PIN → 422 at `pin`), `/:id/coexistence-sync`, `/:id/disconnect` (never deregisters the number).
- **Meta-facing (public):** `GET|POST /webhooks/meta` (verify challenge; `X-Hub-Signature-256`, raw body ≤ 3 MB, 401 `META_SIGNATURE_INVALID`, 503 when storage is down so Meta retries), `POST /meta/deauthorize`, `POST /meta/data-deletion` (form `signed_request`; the latter answers Meta's own `{ url, confirmation_code }` without the envelope), `GET /meta/data-deletion/:code`.
- **Superadmin:** `GET /admin/whatsapp/status`, `GET /admin/whatsapp/events?status=`, `POST /admin/whatsapp/events/:id/replay`, `POST /admin/whatsapp/channels/:id/disconnect { reason }`, `PATCH /admin/whatsapp/channels/:id { label }`, `DELETE /admin/whatsapp/channels/:id` (any status: an active number is disconnected first, then it leaves every list; history kept; connecting it again brings it back), `GET` / `PATCH /admin/whatsapp/channels/:id/profile` (business profile), `PATCH /admin/accounts/:id/whatsapp-billing { metaPayer }`, `POST /admin/accounts/:id/whatsapp/manual-connect { wabaId, phoneNumberId, accessToken }`.
- **Superadmin — Pinnacle Joint Solution credit line (JS):** `GET /admin/whatsapp/joint-solution` → `{ enabled, keyLast4 | null, solutionId | null, currency, shareDelayMinutes, usageEveryHours }` (never the key); `PUT /admin/whatsapp/joint-solution { enabled?, apiKey?, currency?, shareDelayMinutes? (3–30), usageEveryHours? (1–24) }` (key trimmed, no spaces, 8–512, sealed; `null` clears; turning on without a key → 409 `JOINT_SOLUTION_NOT_CONFIGURED`) → same shape; `POST /admin/whatsapp/channels/:id/joint-credit-line/share` (relay if not yet + share at once, then setup continues; 409 not a joint number / already active / paused; 422 `JOINT_SOLUTION_KEY_INVALID`; 502 `JOINT_SOLUTION_PARTNER_ERROR` with Pinnacle's words in `details[0].message`), `…/disable { reason (3–200) }` (sends refused by the gate; the line stays at Meta), `…/enable` → the admin channel row (`creditLineVia`, `creditLineRelayedAt`, `creditLineSharedAt`, `creditLineSuspendedAt`, `creditLineSuspendReason`, `creditLineError` + the account-detail fields); `GET /admin/whatsapp/joint-usage?accountId&from&to` (YYYY-MM-DD, ≤ 92 days, default last 30) → `{ rows: [{ accountId, accountName, wabaId, day, category, metaVolume, metaCostMicros, capturedMicros, recoveredMicros }], totals }`. Writes are blocked while impersonating. A send / call on a Joint Solution number whose line isn't attached → 409 `WA_CREDIT_LINE_INACTIVE`.
- **Dev:** `POST /dev/meta/webhooks { channelId, kind }` (not in production; `MOCK_APIS_ENABLED`).

## 14d. WhatsApp inbox (Phase 10)

- **Off:** with `WHATSAPP_ENABLED=false` every `/inbox/*` route answers **503 `WHATSAPP_NOT_CONFIGURED`** and `/account/inbox-settings` doesn't exist.
- **Permissions:** `inbox.read` (every role) reads; `inbox.reply` (owner, admin, manager, agent) sends, writes notes, closes / reopens, pings typing, uploads and takes a conversation itself; `inbox.assign` (owner, admin, manager) assigns anyone, blocks / unblocks, retries downloads. Impersonators read only (the read marker is a no-op); suspended accounts read only. Another account's ids → 404.
- **List:** `GET /inbox/conversations?status=open|closed&filter=all|unread|mine|unassigned&channelId&q&cursor&limit` (≤ 50) → rows newest first, `meta.nextCursor`; `q` (≥ 2 chars) matches contact names / numbers and message text (`match: { messageId, snippet }`).
- **Detail / messages / panel:** `GET /inbox/conversations/:id` (window, channel, assignee), `GET /:id/messages?before=<olderCursor>|around=<messageId>&limit` (≤ 100, oldest → newest, `meta: { olderCursor, hasNewer }`, reply quotes, sender names; reactions are folded into their target), `GET /:id/contact` (contact, recent calls, other conversations; `callPermission: null` until Phase 12).
- **Send:** `POST /inbox/conversations/:id/messages { clientId (uuid), type, … }` — types `text`, `image`, `video`, `audio`, `voice`, `document`, `sticker` (`mediaToken` from an upload), `location`, `contacts` (`contactIds`), `buttons`, `list`, `cta_url`, `reaction` (`messageId`, `emoji`, `''` removes), `note`; optional `replyToMessageId`. 201 queued, 200 for a repeated `clientId`. 409 `WHATSAPP_WINDOW_CLOSED` (details `windowExpiresAt`), 409 `WHATSAPP_RECIPIENT_BLOCKED`, 409 `WHATSAPP_CHANNEL_NOT_READY`, 422 per field, 429 (60 / min / user). Statuses arrive as `inbox.message.updated` on the topic.
- **Uploads:** `POST /inbox/media` multipart `kind` + `file` (+ `durationSec`) → 201 `{ mediaToken, kind, mimeType, size, fileName, durationSec, voice, expiresAt }` (this user, 24 h, once). 413 `WHATSAPP_MEDIA_TOO_LARGE`, 422 `WHATSAPP_MEDIA_INVALID` (`details[0].message`: `type_mismatch`, `not_allowed`, `stereo_voice`, `corrupt`, `too_long`, `too_short`); 20 / min / user.
- **Actions:** `POST /:id/read` (204; blue ticks when the account sends read receipts), `/:id/unread` (204), `/:id/typing` → `{ sent }`, `PATCH /:id { assignedTo }`, `/:id/close`, `/:id/reopen`, `/:id/block`, `/:id/unblock` (409 when Meta refuses — only after a message in the last 24 h), `POST /inbox/conversations/start { channelId, contactId }` (201 new / 200 existing).
- **Media / retries:** `GET /inbox/messages/:id/media` → `{ url (signed, 5 min), mimeType, fileName, expiresInSec }` (404 until ready); `POST /inbox/messages/:id/retry` (failed outgoing → a new queued message with `retryOf`); `POST /inbox/messages/:id/media/retry` (204; 410 `INBOX_MEDIA_EXPIRED` after 7 days).
- **Other:** `GET /inbox/summary`, `GET /inbox/config` (composer limits, retention days, fake provider flag); `GET|PATCH /account/inbox-settings` (`account.read` / `account.update`); `GET|PATCH /whatsapp/channels/:id/profile`, `POST /whatsapp/channels/:id/profile/photo` (`whatsapp.read` / `whatsapp.manage`).
- **Dev:** `POST /dev/meta/webhooks { channelId, kind, from?, text?, conversationId?, days? }` (44 kinds), `GET /dev/meta/media/:id` (signed fake media), `GET /dev/meta/sent?channelId` (what the fake received) — not in production; `MOCK_APIS_ENABLED`.

## 14e. WhatsApp templates + charges (Phase 11)

- **Off / permissions:** with `WHATSAPP_ENABLED=false` every `/whatsapp/*` route answers 503. `templates.read` (every role) reads; `templates.manage` (owner, admin, manager) creates, edits, submits, deletes, syncs, uploads examples and sets variable sources. Impersonators and suspended accounts read only; another account's ids → 404.
- **Templates:** `GET /whatsapp/templates?channelId&status=A,B&category&purpose&q&includeDeleted` (rows without bodies / examples), `GET /:id` (components, variables + sources, history, usage, `nextEditAt`), `POST /whatsapp/templates { channelId, name, language, category, parameterFormat?, components (Meta JSON), ttlSeconds?, submit? }` (201; `submit: false` keeps a draft), `PATCH /:id` (drafts freely; Meta templates when approved / rejected / paused — 409 `TEMPLATE_EDIT_NOT_ALLOWED` with `status` / `edit_limit` / `category_locked` / `not_editable`), `POST /:id/submit`, `DELETE /:id?scope=language|name` (rows → `DELETED`; 409 for disabled), `PATCH /:id/variables { sources: [{ key, kind, value? }] }`, `POST /:id/media` (multipart `file`: the media header example), `POST /whatsapp/templates/call-permission { channelId, language?, body?, submit? }`, `POST /whatsapp/templates/sync { channelId }` (1 / min / number). Create / edit / submit 20 / h / user (`rl:templates:`). Errors: `TEMPLATE_NAME_TAKEN` (also a name deleted < 30 days ago), `TEMPLATE_LIMIT_REACHED` (250 / 6,000 per WABA, 100 / h), 422 with one detail per field path, 502 `META_API_ERROR`.
- **Sending:** `POST /inbox/conversations/:id/messages { clientId, type: 'template', templateId, variables?: { key: value }, header?: { mediaToken } | { location } }` — works with the window closed; 404 `TEMPLATE_NOT_FOUND`, 409 `TEMPLATE_NOT_APPROVED` / `TEMPLATE_PAUSED` / `TEMPLATE_MARKETING_BLOCKED` (`opted_out` / `dnd` / `stopped_marketing`), 422 `TEMPLATE_VARIABLES_MISSING` (keys only) / `TEMPLATE_PARAMS_INVALID`, 429 `WHATSAPP_FREQUENCY_LIMIT` (`retryAfterSec`). `POST /inbox/conversations/start { channelId, contactId, template? }` creates the chat and sends the first template in one call (`clientId` returned). Every sent message except notes is priced and held first: 422 `WALLET_INSUFFICIENT_BALANCE` / `WALLET_BUDGET_EXCEEDED` with `details[0].path = 'whatsapp'`. Message views carry `template { templateId, name, language, category }` and `billing { payer, category, market, priceMicros, status }`.
- **Prices:** `POST /whatsapp/price-preview { channelId, contactId | phone, templateId | category }` → `{ payer, market, marketLabel, category, priceMicros, currency, note: billed_when_delivered | free_tier_may_apply | customer_pays_meta }` (`inbox.read` or `templates.read`). `GET /wallet/rates` adds `whatsapp { payer, markets: [{ market, label, prices }] }` (selling prices only); `PATCH /wallet/settings { budgets.monthlyWhatsappMicros }`; ledger `type=whatsapp_charge`; usage series `whatsappMicros`.
- **Superadmin (`platform.billing.manage`):** `GET /admin/whatsapp-rates`, `POST /admin/whatsapp-rates/import` (multipart CSV ≤ 2 MB → `{ markets, errors (row numbers), diff }`, nothing saved), `POST /admin/whatsapp-rates { markets, source, note?, effectiveFrom? }`, `GET|PATCH /admin/whatsapp-billing` (markup / fee / hold age + non-INR platform numbers), `PATCH /admin/accounts/:id/whatsapp-billing { metaPayer?, markupBps?, fixedPrices?, platformFeeMicros? }`, `GET /admin/reports/whatsapp-margin?month=YYYY-MM&accountId&format=csv`, `GET /admin/reports/whatsapp-reconciliation?month`.
- **Dev:** `POST /dev/meta/webhooks` adds 14 kinds (58 in total: `template_*` with `templateId`, `user_stopped_marketing` / `user_resumed_marketing` with `from`, `pricing_tier_update`, `run_template_sync`, `run_hold_reaper`, `run_whatsapp_reconcile`, `late_billable_status` with `messageId`); `GET /dev/meta/templates?channelId` (the fake's templates, no bodies).

## 14f. WhatsApp calling (Phase 12)

- **Off / permissions:** `WHATSAPP_ENABLED=false` → every `/whatsapp/*` route 503. `calls.read` (every role) reads settings and permissions; `whatsapp.calling.manage` (owner, admin) changes call settings; `inbox.reply` requests permission; `calls.trigger` places calls and holds them; `calls.answer` (owner, admin, manager, agent) answers / declines and sets availability; `calls.listen` transfers (supervisors). Impersonators read only; another account's ids → 404.
- **Settings:** `GET /whatsapp/channels/:id/calling` (status, unavailable reason, call icon, countries, call hours, callback permission, inbound route / AI program / ring timeout / ring list, permission request text, restrictions, syncedAt); `PATCH` (Meta first, only Meta's changed fields; 409 `WHATSAPP_CALLING_UNAVAILABLE` on coexistence / messaging limit < 2,000 / country; 422 per field: HHMM, IANA zone, ≤ 2 ranges a day without overlap, ≤ 20 holidays, ring list ≤ 50, ring timeout 10–30 s; 502 mapped Meta errors); `POST /…/calling/sync`. 10 / min / number.
- **Permissions:** `GET /whatsapp/call-permissions?channelId&contactId&refresh` (panel state `canCall` / `reason` / `expiresAt` / `nextRequestAt` + history, Meta's answer ≤ 60 s old); `POST /whatsapp/call-permissions/request { channelId, contactId, body? }` → 201 `{ messageId, kind: interactive | template }` (409 `WHATSAPP_CALL_PERMISSION_EXISTS`, 429 `WHATSAPP_CALL_PERMISSION_LIMIT` with `retryAfterSec`, 409 `WHATSAPP_CALL_PERMISSION_TEMPLATE_MISSING` outside the window). 20 / h / user.
- **Calls:** `POST /whatsapp/calls { channelId, contactId, mode: human | ai, program? }` (Idempotency-Key) → 201 `{ callId, mediaTicket?, expiresAt?, wsPath?, call }` — the media ticket of the caller's browser leg on agent calls; dial guard errors `WHATSAPP_CALLING_DISABLED` / `_UNAVAILABLE` / `_RESTRICTED`, `WHATSAPP_CALL_PERMISSION_MISSING`, `WHATSAPP_CALL_PERMISSION_CHECK_FAILED`, `WHATSAPP_CALL_LIMIT_REACHED`, `WHATSAPP_CALL_ACTIVE`, `CALL_NOT_ALLOWED` (dnd / opted_out / blocked), `CALL_OUTSIDE_WINDOW` (`retryAfterSec`), `CALL_LIMIT_REACHED`, `CALL_CAPACITY`, `CALL_AGENT_UNAVAILABLE`, `WALLET_INSUFFICIENT_BALANCE`, 502 `WHATSAPP_CALL_FAILED`. 10 / min / user. `POST /whatsapp/calls/:id/answer` (first wins → `{ callId, mediaTicket, expiresAt, wsPath }`; 409 `WHATSAPP_CALL_TAKEN`, 409 `WHATSAPP_CALL_NOT_RINGING`, 403 when not in the ring), `/decline`, `/hold { on }`, `/transfer { userId? }` (AI calls → ring the team or one user), `POST /calls/:id/media-ticket` (the agent's socket again), `POST /calls/:id/hangup` (Phase 7, any server). Agent actions reach the server holding the call (10 s → 409 `CALL_NOT_ACTIVE`).
- **Lists:** `GET /calls?provider=whatsapp&direction=inbound|outbound&mode=human|ai` (Phase 7 filters); call views add `mode`, `agentUserId` and `whatsapp { channelId, conversationId, direction, metaStatus, metaDuration, answeredBy, transferredTo, timeline }` (never SDP, ICE data or phones).
- **Availability:** `PATCH /users/me/call-availability { status: available | busy | offline }` (self only).
- **Prices:** `GET /wallet/rates` adds `whatsappCalling { payer, pulseSec, markets: [{ market, label, perMinuteMicros }] }` (selling price of one minute, never Meta's cost); ledger `type=whatsapp_call_charge`.
- **Superadmin (`platform.billing.manage`):** `GET /admin/whatsapp-rates?kind=calling`, `POST /admin/whatsapp-rates/import?kind=calling` (CSV `Market, Currency, Per minute` + optional `Calling codes` and volume tier columns such as `50000+` → `{ callingMarkets, errors, diff }`), `POST /admin/whatsapp-rates { kind: 'calling', callingMarkets, source, note?, effectiveFrom? }`, `PATCH /admin/whatsapp-billing { calling: { markupBps?, platformFeePerMinuteMicros?, holdMinutes?, holdExtendMinutes? } }` (`GET` adds `calling` + `callingDefaults`), `PATCH /admin/accounts/:id/whatsapp-billing { calling: { markupBps?, fixedPerMinuteMicros?, platformFeePerMinuteMicros? } | null }`; the margin report adds rows `kind: call` (mismatches = calls charged on our time).
- **Dev:** `POST /dev/meta/webhooks` adds 12 calling kinds (`user_call`, `user_hangup` / `user_dtmf` with `waCallId?` / `digits?`, `permission_reply_accept` / `_permanent` / `_reject`, `permission_expire`, `calling_restricted`, `calling_unrestricted`, `settings_changed`, `call_tier_update`, `run_permission_sweep`; customer kinds take `from`); `POST /dev/meta/calls/user-call { channelId, from? }`; `GET /dev/meta/calls?channelId`.

## 14g. Records & insights (Phase 14)

- **Insights:** `GET /calls/:id/insights` (`calls.read`) → `{ callId, status: pending | done | skipped | failed | null, reason, disposition, dispositionSource: flow | agent | user | ai | null, latest, history[], canRegenerate }`; each version `{ version, status, reason, output { summary, suggestedDisposition, sentiment { label, score }, keyInfo { promiseDate, promiseAmountMicros, callbackAt, disputeReason, wrongNumber, languagePreference, notes }, confidence }, model, costMicros, createdBy, createdAt }`. `POST /calls/:id/insights/regenerate` (`calls.listen`, not while impersonating) → 202 + the view; 409 `CONFLICT_INVALID_STATE` (already running), `INSIGHTS_NOT_AVAILABLE`, `INSIGHTS_DISABLED`; 422 `WALLET_INSUFFICIENT_BALANCE`. Event `call.insights { callId, status, version }` on `call:<id>`.
- **Outcome by hand:** `PATCH /calls/:id/disposition { disposition }` (`calls.trigger`) — an active key of the account (422 `DISPOSITION_UNKNOWN`); source becomes `user`. An AI suggestion only fills an empty outcome; flow / agent / user outcomes are never replaced.
- **Settings:** `GET / PUT /account/insights-settings { enabled?, chatSummaryOnClose?, transcribeHumanCalls? }` (`account.read` / `account.update`; `transcribeHumanCalls` writes the Phase 12 `settings.whatsappCalling.transcribeHumanCalls`). `GET / PUT /account/dispositions { dispositions: { key, label, active }[] }` (≤ 30, unique keys; a key used by calls can't be removed — deactivate it).

- **Chat summaries:** `GET /inbox/conversations/:id/summary` (`inbox.read`, newest first, ≤ 20) → `{ id, status, reason, summary, messageCount, costMicros, createdBy, createdAt }[]`; `POST` (`inbox.reply`) → 202 + the list; 409 `CHAT_SUMMARY_EMPTY` (nothing new since the last summary), `INSIGHTS_DISABLED`, `CONFLICT_INVALID_STATE` (one at a time); 422 `WALLET_INSUFFICIENT_BALANCE`. Event `inbox.conversation.summary { conversationId, summaryId }` on `conversation:<id>`. Rate cards (`/admin/billing/rate-cards`, `/wallet/rates`) gain `sttPerMinuteMicros` (optional in requests).
- **Reports:** `GET /reports/:tab` (`overview`, `calls`, `whatsapp`, `templates`, `campaigns`, `flows`, `agents`, `team`; `reports.read`) with `from` / `to` (account-local `YYYY-MM-DD`, default the last 7 days, ≤ 366 days, else 422 `REPORT_RANGE_INVALID`), `compare`, `channel` (`voice` / `whatsapp`, calls only), one slice at a time (`campaignId` / `flowId` / `agentId` / `userId` / `channelId`, else 422 `VALIDATION_FAILED`), `campaignIds` (campaigns tab, ≤ 10), `includeTest` → `{ tab, range { from, to, timezone }, compareRange, kpis { key, value, previous?, unit: count | percent | seconds | micros }[], series { key, unit, points { day, value }[] }[], table { columns { key, unit }[], rows { id, label, values }[] }, updatedAt }`. Ratios are `null` when the denominator is 0. Built from the daily rollups (METRICS.md), cached 60 s per account + filters (Redis), `ETag` + `If-None-Match` → 304.
- **Calls list (record filters):** `GET /calls?disposition=a,b&sentiment=positive|neutral|negative&hasPromise=true|false&hasSummary=true|false&answeredBy=<userId>&channelId=<numberId>`; the call view adds `dispositionSource` and `insights { status, reason, sentiment, hasPromise, promiseAmountMicros, hasSummary } | null`.
- **Exports (records):** `POST /exports/calls` (`calls.export`; the calls list filters + `from` / `to` account-local days, `includePhone` — full numbers need `contacts.export` too, else 403 — and `includeSummary`), `POST /exports/messages` (`reports.export`; `from`, `to`, `channelId?`, `direction?` — message metadata only, never the text, never notes), `POST /exports/report` (`reports.export`; `tab` + the `GET /reports/:tab` query; 422 `REPORT_RANGE_INVALID` straight away) → 202 `{ id, kind, format: csv | xlsx, status, progress, rowCount, errorMessage, completedAt, expiresAt, createdAt }`; `GET /exports` (recent, newest first, only the kinds the person may export; offset paging) and `GET /exports/:id` (needs the permission of that kind; 404 otherwise) adds `downloadUrl` (signed, 15 min) when `ready`; the file downloads as `<kind>-<accountSlug>-<from>-<to>.<ext>` (`report-<tab>-…` for reports; no personal data). One export at a time per account (409), ≤ 200,000 rows (409 `CONFLICT_INVALID_STATE`), files kept 24 h, never while impersonating, audit `report.exported`. Progress over the `export.progress` socket event.
- **Retention:** `GET /account/retention` (`account.read`) → `{ settings { recordingsDays, callsDays, inboxDays } (null = platform default), effective { … } (what the purge jobs use; inboxDays null = kept forever), platform { callsDays, inboxDays }, cap { callsDays, inboxDays }, bounds { recordingsDays | callsDays | inboxDays: { min, max } } }`; `PUT /account/retention` (`account.update`, any of the three, number or `null`): calls ≥ 7, chats ≥ 30, recordings ≥ 1 and ≤ calls, each ≤ the platform default lowered by the superadmin cap — else 422 `RETENTION_OUT_OF_BOUNDS`; audit `account.retention_updated` (old → new numbers). `PUT /admin/accounts/:id/retention-cap { callsDays, inboxDays }` (superadmin; `null` = no cap; ≤ the platform default) — settings above the cap are clamped by the purge jobs; audit `account.retention_cap_updated` on both sides; the admin account detail adds `retention`. The daily `calls-purge` and `inbox-retention` jobs run per account first, then at the platform default; a recording kept for less than its call loses only the file (`recording.deletedAt` on the call view; `GET /calls/:id/recording` → 404). Rollups are never purged by these jobs.
- **Report e-mails:** `GET / POST /report-subscriptions`, `PATCH / DELETE /report-subscriptions/:id` (`reports.read`, each person only sees their own) — `{ frequency: daily | weekly | monthly, tabs: (overview | calls | whatsapp | campaigns | team)[], hour: 0–23 (account-local, default 9), active }`; ≤ 5 each (422 `REPORT_SUBSCRIPTION_LIMIT`). Sent by `reports-email` (hourly at :05): daily = yesterday, weekly on Mondays = last Monday–Sunday, monthly on the 1st = last month, each against the period before; once per period (the period is checkpointed after enqueue; retries deduplicate in the email queue), only while the person is active and still has `reports.read`. Numbers only. `POST /report-unsubscribe { token }` (no login, 20 / min / IP): the e-mail's signed link (90 days) pauses that e-mail; a bad or old link → 422. Mail apps use the `List-Unsubscribe` / `List-Unsubscribe-Post` headers (RFC 8058 one-click: form post, token in the query).

## 14h. After the call — WhatsApp (Phase 15)

- **Flow "Send WhatsApp" step:** queues during the call (unchanged engine); at call settle every WhatsApp entry becomes a post-call message sent now (`source: flow:<nodeId>`). Config `{ templateName, language (Meta code: hi, en, en_US …), params[], channelId? }` — without `channelId` the account's only connected number. Publishing warns (never blocks, issue `template_not_approved`) when the template isn't approved on that number or no number is connected. "Send SMS" stays queued until phone lines (Phase 18).
- **Outcome rules** `/api/v1/outcome-rules` (`integrations.manage`, dashboard only, ≤ 20 → 422 `OUTCOME_RULE_LIMIT`): `{ name, active, order, when { dispositions[], sentiment[], hasPromise, notAnsweredInARow, callKinds[], flowIds[], campaignIds[] }, send { channelId?, templateId, params [{ from: contact | call | insights | text, key | value }] }, timing { mode: now | after | next_window_hour, delayMinutes? } }`. Evaluated once the call's insights finished (done / skipped / failed — so also with insights off and for unanswered calls), in order, once per call and rule (`source: rule:<ruleId>`, unique). `next_window_hour` = the next full local hour inside the account's calling window. Insight values: `promise_date`, `promise_amount` (₹), `callback_at`; call values: `disposition`, `duration_sec` and the call's variables.
- **Sending** (`postcall.send` on the `whatsapp` queue, delayed to `scheduledAt`): everything is checked again, then the inbox template send with `origin: system`, no sender, the call's `externalRef`, a wallet hold and the marketing limit. Skip reasons (exact): `opted_out`, `dnd`, `no_template`, `template_not_approved`, `no_number`, `no_phone`, `low_balance`, `marketing_limit`, `rule_disabled`, `call_not_eligible` (no contact). A row leaves `scheduled` once; job retries never send twice.
- `GET /api/v1/calls/:id/after-call` (`calls.read` / `calls:read`): `[{ id, source: flow | rule, nodeId, ruleId, ruleName, templateName, language, status: scheduled | sent | skipped | failed, reason, scheduledAt, sentAt, messageId, conversationId }]`. The sent message is in the inbox and its status reaches webhooks as `whatsapp.message.status` with the call's `externalRef`.

## 14i. Google Sheets + CRM (Phase 15)

- `/api/v1/sheet-imports` (`contacts.import`, dashboard only): `POST { name, url, schedule: once | hourly | daily, mapping (import column mapping, existing fields only), updateExisting, tags }` — the URL must be a sheet published as CSV (`https://docs.google.com/spreadsheets/d/e/<id>/pub?…output=csv`, else 422 `SHEET_URL_INVALID`), downloaded at once through the URL guard (≤ 2 redirects, CSV only, the file-import size / row limits) to check it and the mapping; ≤ 5 per account (409). `GET` (never the link), `POST /:id/run` (202; 409 while running), `DELETE /:id` (contacts and the list stay). Runs: `sheets.import` on the contacts queue (`sheet-<id>-<runKey>`), queued by maintenance `sheet-imports` every 15 minutes; each run is a normal import job with the error file.
- Results out: the Apps Script receiver (`docs/integrations/apps-script-receiver.gs`, logic tested in `scripts/lib/sheets-receiver.ts`) — guide `docs/integrations/google-sheets.md`. CRM recipes: `docs/integrations/zapier-make-n8n.md`.

## 15. Versioning & deprecation

- The contract is served at **`GET /api/v1/openapi.json`** (OpenAPI 3.1, raw document — **not** wrapped in the success envelope) and browsable at **`/api/docs`** (Swagger UI, off in production unless `API_DOCS_ENABLED=true`). [ADR 0029](../adr/0029-shared-api-types-via-openapi.md).

- Breaking changes go to `/api/v2`; `/api/v1` keeps working until it is retired.
- Deprecated endpoints send `Deprecation` and `Sunset` headers before removal.
- Additive changes (new optional fields, new endpoints) are not breaking.

## Phase 16 routes (sessions only, never API keys)

- `POST /contacts/:id/erase`, `POST /contacts/bulk-erase`, `GET /contacts/erase-jobs/:id` (`contacts.erase`, not while impersonating).
- `POST /account/export`, `GET /account/exports`, `GET /account/exports/:id` (`account.export`), `POST /account/delete`, `POST /account/delete/cancel` (`account.delete`). A suspended account's owner can still use them.
- `GET /account/compliance`, `GET /account/compliance/export` (`account.read`).
- `/auth/mfa/status|setup|confirm|verify|disable` (the signed-in superadmin).
- `PATCH /admin/accounts/:id/api-limits` (superadmin).

## Phase 17 routes

- `GET /admin/system` (superadmin): build, MongoDB, Redis, queue counts, last backup / drill / release, certificate days, superadmins without 2FA. Cached 10 s, no secrets.
- `POST /csp-report` (public, 60 / min per IP, 16 KB): browsers' CSP violation reports. Logs the directive and the blocked origin only; answers 204.

## Phase 19 continuation: message campaigns

WhatsApp message campaign estimates return eligible recipients, skipped counts, shortfallMicros and per-market/category prices. Create/update accept headerMediaToken (owned composer upload; null clears) and recurring schedules (timezone + recurrence freq/days/time/until). Media is retained independently for recurring and multi-recipient sends. Completion follows provider acceptance, and paused/stopped campaigns do not send queued messages.

## Public API routes (DOCS)

A route an API key may call needs, in the same change:

1. `access({ permission, scope })` after `authenticate({ apiKeys: true })` — exactly one scope per route.
2. OpenAPI: `tags` include `Public API` (use `publicOp()` from `shared/openapi/responses.ts`, or an entry in `src/modules/docs/public-docs.ts`) with `operationId`, a Markdown `description` (scope, limits, idempotency, side effects, main error codes), `x-scope`, a request example and a 2xx example. Common errors are added by `buildPublicSpec`; list extra real ones (`errors: ['503']`).
3. `tests/security/phase15-routes.test.ts`: an `idFor` record for `{id}` paths, a valid body / query when validation would answer first; update the matrix snapshot.
4. `npm run gen:openapi` (also writes the Postman collection), `npm run docs:audit`, guides if the behaviour is new (`docs/api`, `npm run gen:guides`), and run `npm run docs:smoke` before a release.
