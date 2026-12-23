import {
  consoleError,
  type JointRelayInput,
  type JointShareInput,
  type PinnacleConsoleClient,
} from './pinnacle-console.client';
import type { MetaApiError } from './types';

/**
 * JS: in-process Pinnacle console for dev / tests. Knobs by key prefix: `js_bad_…` → the
 * console answers 401 "Authentication failed"; `js_fail_…` → HTTP 200 with
 * `{ status: "failed", message }`. Any other key succeeds. Records every call (never keys).
 */
export const FAKE_CONSOLE_KEY_PREFIXES = {
  valid: 'js_test_',
  invalid: 'js_bad_',
  failure: 'js_fail_',
} as const;

export interface FakeConsoleCall {
  op: 'relay' | 'share';
  input: JointRelayInput | JointShareInput;
}

export interface FakePinnacleConsoleClient extends PinnacleConsoleClient {
  readonly provider: 'fake';
  readonly calls: FakeConsoleCall[];
  /** The next call of `op` throws `error` (default: a 200 `status: failed` body). */
  failNext(op: FakeConsoleCall['op'], error?: MetaApiError): void;
  reset(): void;
}

export const fakeConsoleFailure = (message = 'Credit line could not be shared') =>
  consoleError(200, { status: 'failed', message });

export const createFakePinnacleConsoleClient = (): FakePinnacleConsoleClient => {
  const calls: FakeConsoleCall[] = [];
  const failures: Record<FakeConsoleCall['op'], MetaApiError[]> = { relay: [], share: [] };
  const run = (op: FakeConsoleCall['op'], apiKey: string, input: FakeConsoleCall['input']) => {
    calls.push({ op, input: { ...input } });
    const queued = failures[op].shift();
    if (queued) return Promise.reject(queued);
    if (apiKey.startsWith(FAKE_CONSOLE_KEY_PREFIXES.invalid)) {
      return Promise.reject(
        consoleError(401, { status: 'failed', message: 'Authentication failed' }),
      );
    }
    if (apiKey.startsWith(FAKE_CONSOLE_KEY_PREFIXES.failure)) {
      return Promise.reject(fakeConsoleFailure('WABA is not eligible for the credit line'));
    }
    return Promise.resolve();
  };
  return {
    provider: 'fake',
    calls,
    failNext(op, error = fakeConsoleFailure()) {
      failures[op].push(error);
    },
    reset() {
      calls.length = 0;
      failures.relay = [];
      failures.share = [];
    },
    relayEmbeddedDetails: (apiKey, input) => run('relay', apiKey, input),
    shareCreditLine: (apiKey, input) => run('share', apiKey, input),
  };
};
