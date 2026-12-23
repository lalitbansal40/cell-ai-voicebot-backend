import { describe, expect, it } from 'vitest';

import {
  createFakePinnacleConsoleClient,
  FAKE_CONSOLE_KEY_PREFIXES,
  fakeConsoleFailure,
} from './fake-pinnacle-console';
import { createPinnacleConsoleClient, isConsoleFailureBody } from './pinnacle-console.client';
import { MetaApiError } from './types';

const KEY = 'console-key-abcd1234';

const stub = (status: number, body: unknown) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    );
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
};

const caught = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as MetaApiError,
  );

describe('Pinnacle console client (JS)', () => {
  it('relay posts the ids with the apikey header to the fixed console URL', async () => {
    const { calls, fetchFn } = stub(200, { status: 'success', message: 'ok' });
    const client = createPinnacleConsoleClient({ fetch: fetchFn });
    await client.relayEmbeddedDetails(KEY, {
      wabaId: '111',
      phoneNumberId: '222',
      businessId: '333',
    });
    expect(calls[0]?.url).toBe('https://consolev1.pinbot.ai/api/client-embedded-detail-receiver');
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>).apikey).toBe(KEY);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      waba_id: '111',
      phone_numberid: '222',
      business_id: '333',
    });
  });

  it('share posts business id, currency and WABA', async () => {
    const { calls, fetchFn } = stub(200, { success: true });
    await createPinnacleConsoleClient({ fetch: fetchFn }).shareCreditLine(KEY, {
      businessId: '333',
      wabaId: '111',
      currency: 'INR',
    });
    expect(calls[0]?.url).toBe(
      'https://consolev1.pinbot.ai/api/join-solutions-share-creditline-api',
    );
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      business_id: '333',
      waba_currency: 'INR',
      waba_id: '111',
    });
  });

  it('a 200 with status failed / success false is a failure with the partner words', async () => {
    for (const body of [
      { status: 'FAILURE', message: 'WABA not eligible' },
      { success: false, message: 'WABA not eligible' },
    ]) {
      const { fetchFn } = stub(200, body);
      const err = await caught(
        createPinnacleConsoleClient({ fetch: fetchFn }).shareCreditLine(KEY, {
          businessId: '1',
          wabaId: '2',
          currency: 'INR',
        }),
      );
      expect(err).toBeInstanceOf(MetaApiError);
      expect(err?.message).toBe('WABA not eligible');
      expect(err?.tokenInvalid).toBe(false);
    }
    expect(isConsoleFailureBody({ success: true })).toBe(false);
  });

  it('"Authentication failed", 401 and 403 mean the key is invalid; the key never shows', async () => {
    for (const [status, body] of [
      [200, { status: 'failed', message: 'Authentication failed' }],
      [401, { message: 'nope' }],
      [403, 'Forbidden'],
    ] as const) {
      const { fetchFn } = stub(status, body);
      const err = await caught(
        createPinnacleConsoleClient({ fetch: fetchFn }).relayEmbeddedDetails(KEY, {
          wabaId: '1',
          phoneNumberId: '2',
          businessId: '3',
        }),
      );
      expect(err?.tokenInvalid).toBe(true);
      expect(JSON.stringify(err)).not.toContain(KEY);
    }
  });

  it('network errors are retryable', async () => {
    const fetchFn = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    const err = await caught(
      createPinnacleConsoleClient({ fetch: fetchFn }).relayEmbeddedDetails(KEY, {
        wabaId: '1',
        phoneNumberId: '2',
        businessId: '3',
      }),
    );
    expect(err?.retryable).toBe(true);
  });

  it('the fake: valid / invalid key / failure body knobs, queued failures, calls without keys', async () => {
    const fake = createFakePinnacleConsoleClient();
    const input = { businessId: 'b', wabaId: 'w', currency: 'INR' };
    await expect(
      fake.shareCreditLine(`${FAKE_CONSOLE_KEY_PREFIXES.valid}1`, input),
    ).resolves.toBeUndefined();
    expect(
      (await caught(fake.shareCreditLine(`${FAKE_CONSOLE_KEY_PREFIXES.invalid}1`, input)))
        ?.tokenInvalid,
    ).toBe(true);
    const failure = await caught(
      fake.shareCreditLine(`${FAKE_CONSOLE_KEY_PREFIXES.failure}1`, input),
    );
    expect(failure?.tokenInvalid).toBe(false);
    expect(failure?.message).toMatch(/not eligible/);
    fake.failNext('share', fakeConsoleFailure('later'));
    expect((await caught(fake.shareCreditLine('js_test_2', input)))?.message).toBe('later');
    expect(fake.calls.map((c) => c.op)).toEqual(['share', 'share', 'share', 'share']);
    expect(JSON.stringify(fake.calls)).not.toContain('js_');
  });
});
