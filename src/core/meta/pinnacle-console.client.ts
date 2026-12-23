import { WHATSAPP_JOINT_LIMITS } from '../../config/limits';
import type { Logger } from '../../shared/logger';

import { isPinnacleFailureBody, networkError, pinnacleError, scrubSecrets } from './errors';
import { MetaApiError } from './types';

/**
 * JS: Pinnacle's **console** API (`https://consolev1.pinbot.ai/api/…`) for the Joint Solution
 * credit line of Meta-direct numbers — a different host and key from the partner API of
 * managed numbers (`pinnacle.client.ts`). The key goes in an `apikey` header and is never
 * logged. A 2xx answer with `status: failed|failure|error` or `success: false` is a failure;
 * its `message` is kept (scrubbed, ≤ 300 chars). "Authentication failed" / 401 / 403 →
 * `tokenInvalid` (the console key is wrong).
 */
export interface JointRelayInput {
  wabaId: string;
  phoneNumberId: string;
  businessId: string;
}

export interface JointShareInput {
  businessId: string;
  wabaId: string;
  currency: string;
}

export interface PinnacleConsoleClient {
  readonly provider: 'pinnacle_console' | 'fake';
  /** Step 2: hands the number's ids from Embedded Signup to Pinnacle. */
  relayEmbeddedDetails(apiKey: string, input: JointRelayInput): Promise<void>;
  /** Step 3 (3–4 minutes after step 2): Pinnacle shares its credit line with the WABA. */
  shareCreditLine(apiKey: string, input: JointShareInput): Promise<void>;
}

export interface PinnacleConsoleClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  logger?: Logger;
}

export const JOINT_CONSOLE_PATHS = {
  relay: '/api/client-embedded-detail-receiver',
  share: '/api/join-solutions-share-creditline-api',
} as const;

/** A console answer that means failure (Pinnacle's own body or `success: false`). */
export const isConsoleFailureBody = (json: unknown): boolean =>
  isPinnacleFailureBody(json) ||
  Boolean(
    json &&
    typeof json === 'object' &&
    !Array.isArray(json) &&
    (json as { success?: unknown }).success === false,
  );

/** The `MetaApiError` for a console answer (HTTP error or a failure body). */
export const consoleError = (status: number, json: unknown): MetaApiError => {
  const mapped = pinnacleError(status, json);
  if (mapped) return mapped;
  // a Meta-shaped `{ error: { message } }` relayed by the console
  const inner = (json as { error?: { message?: unknown } }).error;
  const message = scrubSecrets(
    typeof inner?.message === 'string' && inner.message
      ? inner.message
      : `Partner request failed (HTTP ${String(status)})`,
  ).slice(0, WHATSAPP_JOINT_LIMITS.partnerMessageMax);
  return new MetaApiError({
    status,
    code: null,
    subcode: null,
    type: 'provider_error',
    message,
    fbtraceId: null,
    retryable: status === 429 || status >= 500,
    tokenInvalid: status === 401 || status === 403,
  });
};

export const createPinnacleConsoleClient = (
  options: PinnacleConsoleClientOptions = {},
): PinnacleConsoleClient => {
  const baseUrl = (options.baseUrl ?? WHATSAPP_JOINT_LIMITS.consoleBaseUrl).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? WHATSAPP_JOINT_LIMITS.consoleTimeoutMs;
  const doFetch = options.fetch ?? fetch;

  const post = async (
    op: keyof typeof JOINT_CONSOLE_PATHS,
    apiKey: string,
    body: Record<string, string>,
  ): Promise<void> => {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${JOINT_CONSOLE_PATHS[op]}`, {
        method: 'POST',
        headers: { apikey: apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut =
        (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError';
      options.logger?.warn({ op, timedOut }, 'pinnacle console: request failed');
      throw networkError(timedOut);
    }
    const text = await res.text().catch(() => '');
    let json: unknown = null;
    try {
      json = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      json = text ? { message: text.slice(0, 300) } : null;
    }
    if (!res.ok || isConsoleFailureBody(json)) {
      const err = consoleError(res.status, json);
      // ids only: never the key, never the body
      options.logger?.warn(
        { op, status: res.status, tokenInvalid: err.tokenInvalid },
        'pinnacle console: refused',
      );
      throw err;
    }
  };

  return {
    provider: 'pinnacle_console',
    relayEmbeddedDetails: (apiKey, input) =>
      post('relay', apiKey, {
        waba_id: input.wabaId,
        phone_numberid: input.phoneNumberId,
        business_id: input.businessId,
      }),
    shareCreditLine: (apiKey, input) =>
      post('share', apiKey, {
        business_id: input.businessId,
        waba_currency: input.currency,
        waba_id: input.wabaId,
      }),
  };
};
