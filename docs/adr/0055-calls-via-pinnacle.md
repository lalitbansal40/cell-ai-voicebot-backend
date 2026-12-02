# ADR 0055: Calls of a managed number through Pinnacle's Voice Wrapper API

**Status:** Accepted (WPC, 3 Dec 2026) · Prompt: [WA_PINNACLE_CALLING_PROMPT.md](../prompts/WA_PINNACLE_CALLING_PROMPT.md) · Plan: [WA_PINNACLE_CALLING_PLAN.md](../plans/WA_PINNACLE_CALLING_PLAN.md)

Supersedes the "the partner can't carry calls" assumption of [ADR 0053](0053-managed-number-meta-direct-calling.md). Meta direct stays as an option.

## Context

- Calls of a managed (Pinnacle) number over Meta direct fail with Meta code 10 / 2593180: our app may read the partner's WhatsApp account but not act on its calls without App Review (Advanced access) and a Multi-Partner Solution.
- Pinnacle offers the **WhatsApp Voice Wrapper API**: Graph-identical `/{phone}/calls` (connect, pre_accept, accept, terminate), `POST /{phone}/settings`, `GET /{phone}/call_permissions`, header `apikey`, on the same host as messages. The number's Voice request is "Complete" (WebRTC); `calls` webhooks already reach us through the relay.
- The document has **no `GET /{phone}/settings`**. Our code read settings after every write, in the daily job, on Read again and on webhooks; each failed read marked the number "partner doesn't support calling" and our own guard then refused every call.

## Decision

1. Calls via Pinnacle are first-class. Readiness item `partner_calling` (key checked, webhook set, not refused) is blocking; `meta_direct` is informational unless Meta direct is on.
2. Settings are **write-only** on Pinnacle: never read; the row is the truth (`calling.settingsSource = 'partner_write'`), updated by our successful writes and by relayed `account_settings_update` webhooks.
3. Every write sends the whole `calling` object (the document only shows full bodies).
4. "Partner doesn't support calling" is set only when a **write** gets a 404 / unsupported answer, with Pinnacle's words stored (masked). A partner `status: failed` on a write → `WA_PARTNER_CALLING_FAILED` (502) with its words; our row is unchanged.
5. Read again / the daily job / a settings webhook without a calling block run a partner check (key + webhook) and clear a stale mark. Turning Meta direct off leaves calling `disabled`, not `unavailable`.
6. Test calling API on a managed number runs real read-only checks (key, webhook, calls API via a `terminate` of a non-existent call id, permission).

## Consequences

- Managed numbers can call without Meta App Review. Meta and Meta-direct numbers are unchanged.
- Our panel can't show settings changed only in Pinnacle's panel; our next write overwrites Pinnacle-panel call hours.
- `reject` is assumed Graph-identical (not in the document); `user_wa_id` falls back to `+digits` once if refused.
- No env change (`PINNACLE_VOICE_BASE_URL` defaults to the message host), no migration (old marks clear lazily).
