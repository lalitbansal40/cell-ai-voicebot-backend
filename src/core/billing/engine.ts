import { Types, type ClientSession, type PipelineStage } from 'mongoose';

import { BILLING_LIMITS } from '../../config/limits';
import { isDuplicateKeyError } from '../../db/errors';
import { AccountModel } from '../../db/models/account.model';
import {
  LedgerEntryModel,
  type LedgerBreakdown,
  type LedgerEntryDoc,
  type LedgerRefType,
  type LedgerType,
} from '../../db/models/ledger-entry.model';
import { WalletModel, type WalletDoc } from '../../db/models/wallet.model';
import { withTransaction } from '../../db/transaction';
import { AppError, ConflictError, NotFoundError } from '../../shared/errors/app-error';
import { getLogger } from '../../shared/logger';
import { assertMicros } from '../../shared/money';

import {
  availableMicros,
  publishWalletChange,
  type WalletChange,
  type WalletSnapshot,
} from './events';
import { callCharge, holdEstimate, spendShares, type CallUsage } from './pricing';
import { effectiveRateCard, rateCardById } from './rates';
import { withWalletLock } from './wallet-lock';
import { getOrCreateWallet } from './wallets';

/**
 * The ONLY code that changes wallets and ledger rows (PHASE_4_PLAN §1b / ADR 0032):
 * one conditional `findOneAndUpdate` (balance check + change in a single
 * query) and the ledger insert in the same transaction, an idempotency key
 * per operation, side effects (WS, alerts) only after commit.
 */

export interface LedgerRef {
  type: LedgerRefType;
  id: string;
}

export interface EngineResult {
  entries: LedgerEntryDoc[];
  wallet: WalletDoc;
  /** `true` when the idempotency key was already used — nothing changed. */
  replay: boolean;
  /**
   * Only when run inside the caller's session: the change to publish with
   * `publishWalletChange` AFTER the caller's transaction commits.
   */
  change?: WalletChange | null;
}

interface TxOutput {
  result: EngineResult;
  change: WalletChange | null;
}

const snapshot = (w: WalletDoc): WalletSnapshot => ({
  balanceMicros: w.balanceMicros,
  holdMicros: w.holdMicros,
  creditLimitMicros: w.creditLimitMicros,
  lowBalanceThresholdMicros: w.lowBalanceThresholdMicros,
});

const change = (
  accountId: Types.ObjectId,
  after: WalletDoc,
  dBalance: number,
  dHold: number,
): WalletChange => {
  const a = snapshot(after);
  return {
    accountId: accountId.toString(),
    after: a,
    before: { ...a, balanceMicros: a.balanceMicros - dBalance, holdMicros: a.holdMicros - dHold },
  };
};

const oid = (id: Types.ObjectId | string): Types.ObjectId =>
  typeof id === 'string' ? new Types.ObjectId(id) : id;

/** `YYYY-MM` of `date` in `timeZone`. */
export const monthKey = (date: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' })
    .formatToParts(date)
    .reduce<Record<string, string>>((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return `${parts.year ?? '0000'}-${parts.month ?? '00'}`;
};

const accountMonth = async (accountId: Types.ObjectId, session: ClientSession): Promise<string> => {
  const account = await AccountModel.findById(accountId)
    .select({ timezone: 1 })
    .session(session)
    .lean<{ timezone?: string }>();
  return monthKey(new Date(), account?.timezone ?? 'Asia/Kolkata');
};

const walletQueues = new Map<string, Promise<unknown>>();

/**
 * One transaction per wallet at a time in this process, then across processes (`wallet-lock.ts`).
 * Every change writes the same wallet row: run in parallel they conflict, and the driver retries
 * with no pause until it gives up at 120 s. This queue means a process asks Redis once, not once
 * per waiting change.
 */
const inWalletOrder = async <T>(accountId: Types.ObjectId, fn: () => Promise<T>): Promise<T> => {
  const key = accountId.toString();
  const next = (walletQueues.get(key) ?? Promise.resolve()).then(fn);
  const tail = next.catch(() => undefined);
  walletQueues.set(key, tail);
  try {
    return await next;
  } finally {
    if (walletQueues.get(key) === tail) walletQueues.delete(key);
  }
};

/** Runs `fn` in its own transaction, or inside the caller's session (caller publishes). */
const run = async (
  accountId: Types.ObjectId,
  fn: (session: ClientSession) => Promise<TxOutput>,
  outer?: ClientSession,
): Promise<TxOutput> => {
  if (outer) return fn(outer);
  return inWalletOrder(accountId, () =>
    withWalletLock(accountId.toString(), () => withTransaction(fn)),
  );
};

/** Publishes the change after commit (only when we own the transaction). */
const finish = async (out: TxOutput, outer?: ClientSession): Promise<EngineResult> => {
  if (outer) return { ...out.result, change: out.change };
  if (out.change) await publishWalletChange(out.change);
  return out.result;
};

const findByKey = (accountId: Types.ObjectId, key: string, session?: ClientSession) => {
  const q = LedgerEntryModel.findOne({ accountId, idempotencyKey: key });
  if (session) q.session(session);
  return q.lean<LedgerEntryDoc>();
};

const replay = async (
  accountId: Types.ObjectId,
  entries: LedgerEntryDoc[],
  session?: ClientSession,
): Promise<TxOutput> => {
  const q = WalletModel.findOne({ accountId });
  if (session) q.session(session);
  const wallet = await q.lean<WalletDoc>();
  if (!wallet) throw new Error('wallet missing');
  return { result: { entries, wallet, replay: true }, change: null };
};

/** Turns a lost unique-key race (E11000 on the idempotency key) into a replay. */
const raceSafe = async (
  accountId: Types.ObjectId,
  key: string,
  work: () => Promise<EngineResult>,
): Promise<EngineResult> => {
  try {
    return await work();
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const existing = await findByKey(accountId, key);
    if (!existing) throw err;
    return (await replay(accountId, [existing])).result;
  }
};

const insufficient = async (
  accountId: Types.ObjectId,
  amountMicros: number,
  session: ClientSession,
  {
    useCreditLimit,
    budget,
  }: { useCreditLimit: boolean; budget?: 'call' | 'ai' | 'whatsapp'; month?: string },
): Promise<never> => {
  const wallet = await WalletModel.findOne({ accountId }).session(session).lean<WalletDoc>();
  if (!wallet) throw new NotFoundError('Wallet not found');
  const available =
    wallet.balanceMicros - wallet.holdMicros + (useCreditLimit ? wallet.creditLimitMicros : 0);
  if (available >= amountMicros && budget) {
    throw new AppError('WALLET_BUDGET_EXCEEDED', undefined, [
      {
        path: budget === 'whatsapp' ? 'whatsapp' : 'amountMicros',
        message: `Monthly ${budget === 'ai' ? 'AI' : budget === 'whatsapp' ? 'WhatsApp' : 'call'} budget reached`,
      },
    ]);
  }
  throw new AppError('WALLET_INSUFFICIENT_BALANCE', undefined, [
    {
      path: budget === 'whatsapp' ? 'whatsapp' : 'amountMicros',
      message: 'Not enough available balance',
      availableMicros: Math.max(available, 0),
    },
  ]);
};

/** `$expr` that is true when the wallet can spend `amount` (budget optional). */
const canSpend = (
  amount: number,
  {
    useCreditLimit,
    budget,
    month,
  }: { useCreditLimit: boolean; budget?: 'call' | 'ai' | 'whatsapp'; month: string },
) => {
  const available = {
    $subtract: [
      { $add: ['$balanceMicros', useCreditLimit ? '$creditLimitMicros' : 0] },
      '$holdMicros',
    ],
  };
  const clauses: unknown[] = [{ $gte: [available, amount] }];
  if (budget) {
    // wallets created before Phase 11 have no WhatsApp budget / spend fields yet
    const limit =
      budget === 'call'
        ? '$budgets.monthlyCallMicros'
        : budget === 'ai'
          ? '$budgets.monthlyAiMicros'
          : { $ifNull: ['$budgets.monthlyWhatsappMicros', 0] };
    const thisMonth = (value: unknown) => ({
      $cond: [{ $eq: ['$spend.month', month] }, value, 0],
    });
    const spent =
      budget === 'call'
        ? thisMonth('$spend.callMicros')
        : budget === 'ai'
          ? thisMonth({ $add: ['$spend.aiMicros', '$spend.ttsMicros'] })
          : thisMonth({ $ifNull: ['$spend.whatsappMicros', 0] });
    clauses.push({ $or: [{ $eq: [limit, 0] }, { $lte: [{ $add: [spent, amount] }, limit] }] });
  }
  return { $and: clauses };
};

/** Update pipeline: month rollover of `spend`, then the money deltas. */
const moneyPipeline = (
  month: string,
  d: {
    balance?: number;
    hold?: number;
    call?: number;
    ai?: number;
    tts?: number;
    whatsapp?: number;
  },
): PipelineStage[] =>
  [
    {
      $set: {
        spend: {
          $cond: [
            { $eq: ['$spend.month', month] },
            '$spend',
            { month, callMicros: 0, aiMicros: 0, ttsMicros: 0, whatsappMicros: 0 },
          ],
        },
      },
    },
    {
      $set: {
        balanceMicros: { $add: ['$balanceMicros', d.balance ?? 0] },
        holdMicros: { $add: ['$holdMicros', d.hold ?? 0] },
        'spend.callMicros': { $add: ['$spend.callMicros', d.call ?? 0] },
        'spend.aiMicros': { $add: ['$spend.aiMicros', d.ai ?? 0] },
        'spend.ttsMicros': { $add: ['$spend.ttsMicros', d.tts ?? 0] },
        // (a JS bill correction lowers it; never below 0 across a month change)
        'spend.whatsappMicros': {
          $max: [0, { $add: [{ $ifNull: ['$spend.whatsappMicros', 0] }, d.whatsapp ?? 0] }],
        },
        version: { $add: ['$version', 1] },
        updatedAt: '$$NOW',
      },
    },
  ] as PipelineStage[];

const updateWallet = (
  accountId: Types.ObjectId,
  session: ClientSession,
  pipeline: PipelineStage[],
  expr?: Record<string, unknown>,
) =>
  WalletModel.findOneAndUpdate({ accountId, ...(expr ? { $expr: expr } : {}) }, pipeline, {
    session,
    returnDocument: 'after',
    updatePipeline: true,
    timestamps: false,
  } as never).lean<WalletDoc>();

const insertRow = async (
  session: ClientSession,
  row: Partial<LedgerEntryDoc> & { accountId: Types.ObjectId },
): Promise<LedgerEntryDoc> => {
  const [doc] = await LedgerEntryModel.create([{ currency: 'INR', ...row }], { session });
  if (!doc) throw new Error('ledger insert returned nothing');
  return doc.toObject({ transform: false });
};

const releaseRows = async (
  ids: Types.ObjectId[],
  reason: string,
  session: ClientSession,
): Promise<void> => {
  const res = await LedgerEntryModel.updateMany(
    { _id: { $in: ids }, status: 'held' },
    { $set: { status: 'released', releasedAt: new Date(), releaseReason: reason } },
    { session, ledgerRelease: true } as never,
  );
  if (res.modifiedCount !== ids.length) {
    throw new ConflictError('CONFLICT_INVALID_STATE', 'The hold changed meanwhile');
  }
};

// ─────────────────────────────── credit ───────────────────────────────

export interface CreditInput {
  accountId: Types.ObjectId | string;
  type: Extract<LedgerType, 'topup' | 'adjustment' | 'refund'>;
  amountMicros: number;
  ref: LedgerRef;
  idempotencyKey: string;
  note?: string | null;
  createdBy?: Types.ObjectId | string | null;
}

/**
 * Adds money (top-up, credit adjustment, refund reversal). Inside a caller's
 * session the wallet must already exist (transactions read a snapshot).
 */
export const credit = async (
  input: CreditInput,
  { session: outer }: { session?: ClientSession } = {},
): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Credit must be positive');
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, input.idempotencyKey, async () => {
    const out = await run(
      accountId,
      async (session) => {
        const existing = await findByKey(accountId, input.idempotencyKey, session);
        if (existing) return replay(accountId, [existing], session);
        const month = await accountMonth(accountId, session);
        const wallet = await updateWallet(
          accountId,
          session,
          moneyPipeline(month, { balance: amount }),
        );
        if (!wallet) throw new NotFoundError('Wallet not found');
        const entry = await insertRow(session, {
          accountId,
          type: input.type,
          direction: 'credit',
          status: 'captured',
          amountMicros: amount,
          balanceAfterMicros: wallet.balanceMicros,
          ref: input.ref,
          idempotencyKey: input.idempotencyKey,
          note: input.note ?? null,
          createdBy: input.createdBy ? oid(input.createdBy) : null,
        });
        return {
          result: { entries: [entry], wallet, replay: false },
          change: change(accountId, wallet, amount, 0),
        };
      },
      outer,
    );
    return finish(out, outer);
  });
};

// ─────────────────────────────── holds ───────────────────────────────

export interface HoldInput {
  accountId: Types.ObjectId | string;
  ref: LedgerRef;
  idempotencyKey: string;
  /** Default: `callHoldMinutes` of call + AI at the account's prices. */
  estimateMicros?: number;
}

/** Reserves money for a call (may use the credit limit; counts against the call budget). */
export const holdForCall = async (input: HoldInput): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const card = await effectiveRateCard(accountId);
  const amount = assertMicros(input.estimateMicros ?? holdEstimate(card));
  if (amount <= 0) throw new RangeError('Hold must be positive');
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, input.idempotencyKey, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, input.idempotencyKey, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: true, budget: 'call' as const, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { hold: amount }),
        canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: 'call_charge',
        direction: 'debit',
        status: 'held',
        amountMicros: amount,
        ref: input.ref,
        rateCardId: new Types.ObjectId(card.id),
        idempotencyKey: input.idempotencyKey,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, 0, amount),
      };
    });
    return finish(out);
  });
};

const loadHold = async (
  accountId: Types.ObjectId,
  holdId: Types.ObjectId,
  session?: ClientSession,
): Promise<{ root: LedgerEntryDoc; held: LedgerEntryDoc[] }> => {
  const q = LedgerEntryModel.findOne({ _id: holdId, accountId, holdId: null });
  if (session) q.session(session);
  const root = await q.lean<LedgerEntryDoc>();
  if (
    !root ||
    root.type !== 'call_charge' ||
    root.direction !== 'debit' ||
    root.status === 'captured'
  ) {
    throw new NotFoundError('Hold not found');
  }
  const rows = LedgerEntryModel.find({
    accountId,
    status: 'held',
    $or: [{ _id: holdId }, { holdId }],
  });
  if (session) rows.session(session);
  const held = await rows.lean<LedgerEntryDoc[]>();
  return { root, held };
};

export interface ExtendInput {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  idempotencyKey: string;
  /** Default: `callHoldExtendMinutes` at the hold's prices. */
  addMicros?: number;
}

export type ExtendResult =
  | ({ ok: true } & EngineResult)
  | { ok: false; reason: 'insufficient' | 'budget'; availableMicros: number };

/**
 * Adds to a running call's hold. When the wallet can't pay, the call must
 * end gracefully (Phase 7) — this never throws for money reasons.
 */
export const extendHold = async (input: ExtendInput): Promise<ExtendResult> => {
  const accountId = oid(input.accountId);
  const holdId = oid(input.holdId);
  const { root } = await loadHold(accountId, holdId);
  if (root.status !== 'held') {
    throw new ConflictError('CONFLICT_INVALID_STATE', 'This hold is already settled or released');
  }
  const card = await rateCardById(root.rateCardId ?? (await effectiveRateCard(accountId)).id);
  const amount = assertMicros(
    input.addMicros ?? holdEstimate(card, BILLING_LIMITS.callHoldExtendMinutes),
  );
  if (amount <= 0) throw new RangeError('Extension must be positive');
  try {
    const result = await raceSafe(accountId, input.idempotencyKey, async () => {
      const out = await run(accountId, async (session) => {
        const existing = await findByKey(accountId, input.idempotencyKey, session);
        if (existing) return replay(accountId, [existing], session);
        const current = await LedgerEntryModel.findById(holdId)
          .session(session)
          .lean<LedgerEntryDoc>();
        if (current?.status !== 'held') {
          throw new ConflictError(
            'CONFLICT_INVALID_STATE',
            'This hold is already settled or released',
          );
        }
        const month = await accountMonth(accountId, session);
        const rule = { useCreditLimit: true, budget: 'call' as const, month };
        const wallet = await updateWallet(
          accountId,
          session,
          moneyPipeline(month, { hold: amount }),
          canSpend(amount, rule),
        );
        if (!wallet) return insufficient(accountId, amount, session, rule);
        const entry = await insertRow(session, {
          accountId,
          type: 'call_charge',
          direction: 'debit',
          status: 'held',
          amountMicros: amount,
          ref: root.ref,
          holdId,
          rateCardId: root.rateCardId ?? null,
          idempotencyKey: input.idempotencyKey,
        });
        return {
          result: { entries: [entry], wallet, replay: false },
          change: change(accountId, wallet, 0, amount),
        };
      });
      return finish(out);
    });
    return { ok: true, ...result };
  } catch (err) {
    if (err instanceof AppError && err.code === 'WALLET_INSUFFICIENT_BALANCE') {
      return {
        ok: false,
        reason: 'insufficient',
        availableMicros: err.details?.[0]?.availableMicros ?? 0,
      };
    }
    if (err instanceof AppError && err.code === 'WALLET_BUDGET_EXCEEDED') {
      const wallet = await getOrCreateWallet(accountId);
      return {
        ok: false,
        reason: 'budget',
        availableMicros: Math.max(availableMicros(snapshot(wallet)), 0),
      };
    }
    throw err;
  }
};

export interface SettleInput {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  usage: CallUsage;
}

const SETTLED = 'settled';

/**
 * Ends a call: releases every row of the hold and inserts the real charge
 * (prices snapshotted on the hold). Never fails for lack of balance — an
 * overrun past the hold may take the balance below 0.
 */
export const settleCall = async (input: SettleInput): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const holdId = oid(input.holdId);
  const key = `settle:${holdId.toString()}`;
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const { root, held } = await loadHold(accountId, holdId, session);
      if (root.status === 'released') {
        if (root.releaseReason === SETTLED) return replay(accountId, [], session);
        throw new ConflictError(
          'CONFLICT_INVALID_STATE',
          'This hold was released without a charge',
        );
      }
      const card = await rateCardById(root.rateCardId ?? (await effectiveRateCard(accountId)).id);
      const charge = callCharge(card, input.usage);
      const holdTotal = held.reduce((sum, r) => sum + r.amountMicros, 0);
      await releaseRows(
        held.map((r) => r._id),
        SETTLED,
        session,
      );
      const shares = spendShares(charge.breakdown);
      const month = await accountMonth(accountId, session);
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, {
          balance: -charge.totalMicros,
          hold: -holdTotal,
          call: shares.callMicros,
          ai: shares.aiMicros,
          tts: shares.ttsMicros,
        }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      const entries: LedgerEntryDoc[] = [];
      if (charge.totalMicros > 0) {
        entries.push(
          await insertRow(session, {
            accountId,
            type: 'call_charge',
            direction: 'debit',
            status: 'captured',
            amountMicros: charge.totalMicros,
            balanceAfterMicros: wallet.balanceMicros,
            breakdown: charge.breakdown,
            ref: root.ref,
            holdId,
            rateCardId: root.rateCardId ?? null,
            idempotencyKey: key,
          }),
        );
      }
      if (charge.totalMicros > holdTotal) {
        getLogger().warn(
          {
            accountId: accountId.toString(),
            holdId: holdId.toString(),
            overrunMicros: charge.totalMicros - holdTotal,
          },
          'billing: call charge exceeded its hold',
        );
      }
      return {
        result: { entries, wallet, replay: false },
        change: change(accountId, wallet, -charge.totalMicros, -holdTotal),
      };
    });
    return finish(out);
  });
};

/** Releases a hold without a charge (unanswered, failed, stale). No-op if already released. */
export const releaseHold = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  reason: string;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const holdId = oid(input.holdId);
  const out = await run(accountId, async (session) => {
    const { root, held } = await loadHold(accountId, holdId, session);
    if (root.status !== 'held' || held.length === 0) return replay(accountId, [], session);
    const total = held.reduce((sum, r) => sum + r.amountMicros, 0);
    await releaseRows(
      held.map((r) => r._id),
      input.reason.slice(0, 60),
      session,
    );
    const month = await accountMonth(accountId, session);
    const wallet = await updateWallet(accountId, session, moneyPipeline(month, { hold: -total }));
    if (!wallet) throw new NotFoundError('Wallet not found');
    return {
      result: { entries: [], wallet, replay: false },
      change: change(accountId, wallet, 0, -total),
    };
  });
  return finish(out);
};

// ─────────────────────────────── direct charges ───────────────────────────────

export interface UsageInput {
  accountId: Types.ObjectId | string;
  type: Extract<LedgerType, 'ai_charge' | 'tts_charge'>;
  amountMicros: number;
  breakdown?: LedgerBreakdown;
  ref: LedgerRef;
  idempotencyKey: string;
}

/** AI / TTS usage outside a call hold — prepaid only (never the credit limit), AI budget. */
export const chargeUsage = async (input: UsageInput): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Charge must be positive');
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, input.idempotencyKey, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, input.idempotencyKey, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: false, budget: 'ai' as const, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, {
          balance: -amount,
          ...(input.type === 'ai_charge' ? { ai: amount } : { tts: amount }),
        }),
        canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: input.type,
        direction: 'debit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        breakdown: input.breakdown ?? null,
        ref: input.ref,
        idempotencyKey: input.idempotencyKey,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, -amount, 0),
      };
    });
    return finish(out);
  });
};

// ─────────────────────────────── recorded voice (VAPI) ───────────────────────────────

/**
 * Reserves one Cell24x7 batch (numbers × 15 s pulses × price) before the submit; same
 * spend rule as a phone call hold. Key `vapi-hold-<campaignId>-<batchNo>` (replays).
 */
export const holdForVoiceApi = async (input: {
  accountId: Types.ObjectId | string;
  campaignId: string;
  batchNo: number;
  amountMicros: number;
  breakdown: LedgerBreakdown;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Hold must be positive');
  const key = `vapi-hold-${input.campaignId}-${String(input.batchNo)}`;
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: true, budget: 'call' as const, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { hold: amount }),
        canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: 'voice_broadcast_charge',
        direction: 'debit',
        status: 'held',
        amountMicros: amount,
        breakdown: { ...input.breakdown, kind: 'voice_broadcast' },
        ref: { type: 'campaign', id: input.campaignId },
        idempotencyKey: key,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, 0, amount),
      };
    });
    return finish(out);
  });
};

const loadVoiceApiHold = async (
  accountId: Types.ObjectId,
  holdId: Types.ObjectId | string,
  session: ClientSession,
): Promise<LedgerEntryDoc> => {
  const root = await LedgerEntryModel.findOne({ _id: oid(holdId), accountId, holdId: null })
    .session(session)
    .lean<LedgerEntryDoc>();
  if (root?.type !== 'voice_broadcast_charge' || root.direction !== 'debit') {
    throw new NotFoundError('Hold not found');
  }
  return root;
};

/** Cell24x7 accepted the batch (its credits are spent): the hold becomes a captured charge. */
export const captureVoiceApi = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  campaignId: string;
  batchNo: number;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const key = `vapi-capture-${input.campaignId}-${String(input.batchNo)}`;
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const root = await loadVoiceApiHold(accountId, input.holdId, session);
      if (root.status !== 'held') {
        throw new ConflictError('CONFLICT_INVALID_STATE', 'This hold was released already');
      }
      await releaseRows([root._id], 'captured', session);
      const amount = root.amountMicros;
      const month = await accountMonth(accountId, session);
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: -amount, hold: -amount, call: amount }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      const entry = await insertRow(session, {
        accountId,
        type: 'voice_broadcast_charge',
        direction: 'debit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        breakdown: root.breakdown ?? null,
        ref: root.ref,
        holdId: root._id,
        idempotencyKey: key,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, -amount, -amount),
      };
    });
    return finish(out);
  });
};

/** The batch never reached Cell24x7 (refused / resolved as not submitted): the hold goes back. */
export const releaseVoiceApi = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  reason: string;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const out = await run(accountId, async (session) => {
    const root = await loadVoiceApiHold(accountId, input.holdId, session);
    if (root.status !== 'held') return replay(accountId, [], session);
    await releaseRows([root._id], input.reason.slice(0, 60), session);
    const month = await accountMonth(accountId, session);
    const wallet = await updateWallet(
      accountId,
      session,
      moneyPipeline(month, { hold: -root.amountMicros }),
    );
    if (!wallet) throw new NotFoundError('Wallet not found');
    return {
      result: { entries: [], wallet, replay: false },
      change: change(accountId, wallet, 0, -root.amountMicros),
    };
  });
  return finish(out);
};

// ─────────────────────────────── WhatsApp messages (Phase 11) ───────────────────────────────

export interface WhatsAppHoldInput {
  accountId: Types.ObjectId | string;
  /** The message's `clientId` (key `wa-hold-<clientId>`: a duplicate send replays the hold). */
  clientId: string;
  amountMicros: number;
  breakdown: LedgerBreakdown;
  ref: LedgerRef;
}

/**
 * Reserves the price of one WhatsApp message at send time (may use the credit limit,
 * counts against the WhatsApp budget). Refused → the message is never created.
 */
export const holdForWhatsApp = async (input: WhatsAppHoldInput): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Hold must be positive');
  const key = `wa-hold-${input.clientId}`;
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: true, budget: 'whatsapp' as const, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { hold: amount }),
        canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: 'whatsapp_charge',
        direction: 'debit',
        status: 'held',
        amountMicros: amount,
        breakdown: { ...input.breakdown, kind: 'whatsapp' },
        ref: input.ref,
        idempotencyKey: key,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, 0, amount),
      };
    });
    return finish(out);
  });
};

/** The root row of a WhatsApp hold (never a call hold). */
export const loadWhatsAppHold = async (
  accountId: Types.ObjectId | string,
  holdId: Types.ObjectId | string,
  session?: ClientSession,
): Promise<LedgerEntryDoc> => {
  const q = LedgerEntryModel.findOne({ _id: oid(holdId), accountId: oid(accountId), holdId: null });
  if (session) q.session(session);
  const root = await q.lean<LedgerEntryDoc>();
  if (root?.type !== 'whatsapp_charge' || root.direction !== 'debit') {
    throw new NotFoundError('Hold not found');
  }
  return root;
};

const CAPTURED = 'captured';

/**
 * Meta billed the message: the held price becomes a captured charge (price fixed at
 * send). Key `wa-capture-<messageId>`. A hold already released without a capture
 * throws — the caller takes the late path (`chargeWhatsAppLate`).
 */
export const captureWhatsApp = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  messageId: string;
  note?: string | null;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const key = `wa-capture-${input.messageId}`;
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const root = await loadWhatsAppHold(accountId, input.holdId, session);
      if (root.status !== 'held') {
        throw new ConflictError('CONFLICT_INVALID_STATE', 'This hold was released already');
      }
      await releaseRows([root._id], CAPTURED, session);
      const amount = root.amountMicros;
      const month = await accountMonth(accountId, session);
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: -amount, hold: -amount, whatsapp: amount }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      const entry = await insertRow(session, {
        accountId,
        type: 'whatsapp_charge',
        direction: 'debit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        breakdown: root.breakdown ?? null,
        ref: root.ref,
        holdId: root._id,
        idempotencyKey: key,
        note: input.note ?? null,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, -amount, -amount),
      };
    });
    return finish(out);
  });
};

/** Meta didn't bill it (free, failed, no status in time): the hold goes back. No-op when done. */
export const releaseWhatsApp = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  reason: string;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const out = await run(accountId, async (session) => {
    const root = await loadWhatsAppHold(accountId, input.holdId, session);
    if (root.status !== 'held') return replay(accountId, [], session);
    await releaseRows([root._id], input.reason.slice(0, 60), session);
    const month = await accountMonth(accountId, session);
    const wallet = await updateWallet(
      accountId,
      session,
      moneyPipeline(month, { hold: -root.amountMicros }),
    );
    if (!wallet) throw new NotFoundError('Wallet not found');
    return {
      result: { entries: [], wallet, replay: false },
      change: change(accountId, wallet, 0, -root.amountMicros),
    };
  });
  return finish(out);
};

/**
 * Releases many WhatsApp holds of one account in one transaction (the 72-hour reaper):
 * only rows still `held` are released; the wallet's hold drops by their sum. Returns
 * the released hold ids.
 */
export const releaseWhatsAppMany = async (input: {
  accountId: Types.ObjectId | string;
  holdIds: (Types.ObjectId | string)[];
  reason: string;
}): Promise<{ released: Types.ObjectId[] }> => {
  const accountId = oid(input.accountId);
  if (!input.holdIds.length) return { released: [] };
  let released: Types.ObjectId[] = [];
  const out = await run(accountId, async (session) => {
    released = [];
    const rows = await LedgerEntryModel.find({
      _id: { $in: input.holdIds.map(oid) },
      accountId,
      type: 'whatsapp_charge',
      direction: 'debit',
      status: 'held',
      holdId: null,
    })
      .select({ amountMicros: 1 })
      .session(session)
      .lean<{ _id: Types.ObjectId; amountMicros: number }[]>();
    if (!rows.length) return replay(accountId, [], session);
    await releaseRows(
      rows.map((r) => r._id),
      input.reason.slice(0, 60),
      session,
    );
    const total = rows.reduce((sum, r) => sum + r.amountMicros, 0);
    released = rows.map((r) => r._id);
    const month = await accountMonth(accountId, session);
    const wallet = await updateWallet(accountId, session, moneyPipeline(month, { hold: -total }));
    if (!wallet) throw new NotFoundError('Wallet not found');
    return {
      result: { entries: [], wallet, replay: false },
      change: change(accountId, wallet, 0, -total),
    };
  });
  released = out.result.replay ? [] : released;
  await finish(out);
  return { released };
};

/**
 * A billable status after the hold was released (72 h reaper, an early `failed`):
 * a direct captured debit at the price fixed at send. May take the balance below 0
 * (Meta billed us already). Key `wa-late-<messageId>`.
 */
export const chargeWhatsAppLate = async (input: {
  accountId: Types.ObjectId | string;
  messageId: string;
  amountMicros: number;
  breakdown: LedgerBreakdown;
  ref: LedgerRef;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Charge must be positive');
  const key = `wa-late-${input.messageId}`;
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: -amount, whatsapp: amount }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      assertMicros(wallet.balanceMicros, { allowNegative: true });
      const entry = await insertRow(session, {
        accountId,
        type: 'whatsapp_charge',
        direction: 'debit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        breakdown: { ...input.breakdown, kind: 'whatsapp' },
        ref: input.ref,
        idempotencyKey: key,
        note: 'Late WhatsApp charge (Meta billed after the hold was released)',
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, -amount, 0),
      };
    });
    return finish(out);
  });
};

/**
 * JS: Meta billed the Pinnacle Joint Solution credit line for messages our per-message
 * charges did not cover (sent outside NotifyNow). `amountMicros > 0`: a captured
 * `whatsapp_charge` debit that may take the balance below 0 (Meta billed already).
 * `< 0`: a `refund` credit ("WhatsApp Meta bill correction") when Meta's bill went down.
 * `write` runs in the same transaction (the usage row, conditional on what the caller read):
 * if it throws, nothing is posted. One key per posting (the caller's row + sequence).
 */
export const postWhatsAppOutsideUsage = async (input: {
  accountId: Types.ObjectId | string;
  amountMicros: number;
  idempotencyKey: string;
  breakdown: LedgerBreakdown;
  ref: LedgerRef;
  note: string;
  write?: (session: ClientSession) => Promise<void>;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  if (!Number.isSafeInteger(input.amountMicros) || input.amountMicros === 0) {
    throw new RangeError('Amount must be a non-zero whole number of micros');
  }
  const debit = input.amountMicros > 0;
  const amount = assertMicros(Math.abs(input.amountMicros));
  const key = input.idempotencyKey;
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const delta = debit ? -amount : amount;
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: delta, whatsapp: -delta }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      assertMicros(wallet.balanceMicros, { allowNegative: true });
      const entry = await insertRow(session, {
        accountId,
        type: debit ? 'whatsapp_charge' : 'refund',
        direction: debit ? 'debit' : 'credit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        breakdown: { ...input.breakdown, kind: 'whatsapp' },
        ref: input.ref,
        idempotencyKey: key,
        note: input.note.slice(0, 300),
      });
      if (input.write) await input.write(session);
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, delta, 0),
      };
    });
    return finish(out);
  });
};

/** JS: `ref.id` prefix of the usage job's ledger entries (charges and bill corrections). */
export const JOINT_USAGE_REF_PREFIX = 'wa-joint:';

/**
 * JS: a usage job bill correction (a `refund` credit, ref `usage` / `wa-joint:…`) — spend
 * reports subtract these from WhatsApp spend so they match `spend.whatsappMicros`.
 */
export const JOINT_REFUND_MATCH = {
  type: 'refund',
  direction: 'credit',
  status: 'captured',
  'ref.type': 'usage',
  'ref.id': { $regex: `^${JOINT_USAGE_REF_PREFIX}` },
} as const;

export const isJointRefund = (entry: Pick<LedgerEntryDoc, 'type' | 'direction' | 'ref'>): boolean =>
  entry.type === 'refund' &&
  entry.direction === 'credit' &&
  entry.ref?.type === 'usage' &&
  entry.ref.id.startsWith(JOINT_USAGE_REF_PREFIX);

/** JS: what a usage row's ledger entries hold, net (debits − credits, captured only). */
export const ledgerNetByRef = async (
  accountId: Types.ObjectId | string,
  ref: LedgerRef,
): Promise<{ netMicros: number; metaCostMicros: number }> => {
  const rows = await LedgerEntryModel.aggregate<{ _id: string; total: number; meta: number }>([
    {
      $match: {
        accountId: oid(accountId),
        'ref.type': ref.type,
        'ref.id': ref.id,
        status: 'captured',
      },
    },
    {
      $group: {
        _id: '$direction',
        total: { $sum: '$amountMicros' },
        meta: { $sum: { $ifNull: ['$breakdown.metaCostMicros', 0] } },
      },
    },
  ]);
  const of = (d: string) => rows.find((r) => r._id === d);
  return {
    netMicros: (of('debit')?.total ?? 0) - (of('credit')?.total ?? 0),
    metaCostMicros: (of('debit')?.meta ?? 0) - (of('credit')?.meta ?? 0),
  };
};

// ──────────────────────── WhatsApp calls (Phase 12) ────────────────────────

/** The root row of a WhatsApp call hold (never a Phase 7 call hold or a message hold). */
export const loadWhatsAppCallHold = async (
  accountId: Types.ObjectId | string,
  holdId: Types.ObjectId | string,
  session?: ClientSession,
): Promise<{ root: LedgerEntryDoc; held: LedgerEntryDoc[] }> => {
  const acc = oid(accountId);
  const id = oid(holdId);
  const q = LedgerEntryModel.findOne({ _id: id, accountId: acc, holdId: null });
  if (session) q.session(session);
  const root = await q.lean<LedgerEntryDoc>();
  if (
    root?.type !== 'whatsapp_call_charge' ||
    root.direction !== 'debit' ||
    root.status === 'captured'
  ) {
    throw new NotFoundError('Hold not found');
  }
  const rows = LedgerEntryModel.find({
    accountId: acc,
    status: 'held',
    $or: [{ _id: id }, { holdId: id }],
  });
  if (session) rows.session(session);
  return { root, held: await rows.lean<LedgerEntryDoc[]>() };
};

/**
 * Reserves `holdMinutes` of a business-initiated WhatsApp call at dial (credit limit
 * allowed; calls share the call budget). Key `wa-call-hold-<callId>`.
 */
export const holdForWhatsAppCall = async (input: {
  accountId: Types.ObjectId | string;
  callId: string;
  amountMicros: number;
  breakdown: LedgerBreakdown;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Hold must be positive');
  const key = `wa-call-hold-${input.callId}`;
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: true, budget: 'call' as const, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { hold: amount }),
        canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: 'whatsapp_call_charge',
        direction: 'debit',
        status: 'held',
        amountMicros: amount,
        breakdown: { ...input.breakdown, kind: 'whatsapp_call' },
        ref: { type: 'call', id: input.callId },
        idempotencyKey: key,
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, 0, amount),
      };
    });
    return finish(out);
  });
};

/** Adds to a live WhatsApp call's hold (never throws for money: `ok: false` → the call ends). */
export const extendWhatsAppCallHold = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  callId: string;
  /** 1, 2, 3 … (`wa-call-extend-<callId>-<n>`). */
  n: number;
  amountMicros: number;
}): Promise<ExtendResult> => {
  const accountId = oid(input.accountId);
  const holdId = oid(input.holdId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Extension must be positive');
  const key = `wa-call-extend-${input.callId}-${String(input.n)}`;
  const { root } = await loadWhatsAppCallHold(accountId, holdId);
  if (root.status !== 'held') {
    throw new ConflictError('CONFLICT_INVALID_STATE', 'This hold is already settled or released');
  }
  try {
    const result = await raceSafe(accountId, key, async () => {
      const out = await run(accountId, async (session) => {
        const existing = await findByKey(accountId, key, session);
        if (existing) return replay(accountId, [existing], session);
        const month = await accountMonth(accountId, session);
        const rule = { useCreditLimit: true, budget: 'call' as const, month };
        const wallet = await updateWallet(
          accountId,
          session,
          moneyPipeline(month, { hold: amount }),
          canSpend(amount, rule),
        );
        if (!wallet) return insufficient(accountId, amount, session, rule);
        const entry = await insertRow(session, {
          accountId,
          type: 'whatsapp_call_charge',
          direction: 'debit',
          status: 'held',
          amountMicros: amount,
          ref: root.ref,
          holdId,
          idempotencyKey: key,
        });
        return {
          result: { entries: [entry], wallet, replay: false },
          change: change(accountId, wallet, 0, amount),
        };
      });
      return finish(out);
    });
    return { ok: true, ...result };
  } catch (err) {
    if (err instanceof AppError && err.code === 'WALLET_INSUFFICIENT_BALANCE') {
      return {
        ok: false,
        reason: 'insufficient',
        availableMicros: err.details?.[0]?.availableMicros ?? 0,
      };
    }
    if (err instanceof AppError && err.code === 'WALLET_BUDGET_EXCEEDED') {
      const wallet = await getOrCreateWallet(accountId);
      return {
        ok: false,
        reason: 'budget',
        availableMicros: Math.max(availableMicros(snapshot(wallet)), 0),
      };
    }
    throw err;
  }
};

/**
 * Ends a WhatsApp call's money: every held row goes back and the real charge (pulses
 * from Meta's `duration`) is captured — may exceed the hold (balance can go below 0,
 * Meta billed us). 0 → only the release. Key `wa-call-settle-<callId>`.
 */
export const settleWhatsAppCall = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  callId: string;
  amountMicros: number;
  breakdown: LedgerBreakdown;
  note?: string | null;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const holdId = oid(input.holdId);
  const amount = assertMicros(input.amountMicros);
  if (amount < 0) throw new RangeError('Charge must not be negative');
  const key = `wa-call-settle-${input.callId}`;
  return raceSafe(accountId, key, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, key, session);
      if (existing) return replay(accountId, [existing], session);
      const { root, held } = await loadWhatsAppCallHold(accountId, holdId, session);
      if (root.status === 'released') {
        if (root.releaseReason === SETTLED) return replay(accountId, [], session);
        throw new ConflictError(
          'CONFLICT_INVALID_STATE',
          'This hold was released without a charge',
        );
      }
      const holdTotal = held.reduce((sum, r) => sum + r.amountMicros, 0);
      await releaseRows(
        held.map((r) => r._id),
        SETTLED,
        session,
      );
      const month = await accountMonth(accountId, session);
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: -amount, hold: -holdTotal, call: amount }),
      );
      if (!wallet) throw new NotFoundError('Wallet not found');
      assertMicros(wallet.balanceMicros, { allowNegative: true });
      const entries: LedgerEntryDoc[] = [];
      if (amount > 0) {
        entries.push(
          await insertRow(session, {
            accountId,
            type: 'whatsapp_call_charge',
            direction: 'debit',
            status: 'captured',
            amountMicros: amount,
            balanceAfterMicros: wallet.balanceMicros,
            breakdown: { ...input.breakdown, kind: 'whatsapp_call' },
            ref: root.ref,
            holdId,
            idempotencyKey: key,
            note: input.note ?? null,
          }),
        );
      }
      if (amount > holdTotal) {
        getLogger().warn(
          {
            accountId: accountId.toString(),
            holdId: holdId.toString(),
            overrunMicros: amount - holdTotal,
          },
          'billing: whatsapp call charge exceeded its hold',
        );
      }
      return {
        result: { entries, wallet, replay: false },
        change: change(accountId, wallet, -amount, -holdTotal),
      };
    });
    return finish(out);
  });
};

/** A WhatsApp call that cost nothing (never connected / failed): the hold goes back. No-op when done. */
export const releaseWhatsAppCallHold = async (input: {
  accountId: Types.ObjectId | string;
  holdId: Types.ObjectId | string;
  reason: string;
}): Promise<EngineResult> => {
  const accountId = oid(input.accountId);
  const out = await run(accountId, async (session) => {
    const { root, held } = await loadWhatsAppCallHold(accountId, input.holdId, session);
    if (root.status !== 'held') return replay(accountId, [], session);
    const total = held.reduce((sum, r) => sum + r.amountMicros, 0);
    await releaseRows(
      held.map((r) => r._id),
      input.reason.slice(0, 60),
      session,
    );
    const month = await accountMonth(accountId, session);
    const wallet = await updateWallet(accountId, session, moneyPipeline(month, { hold: -total }));
    if (!wallet) throw new NotFoundError('Wallet not found');
    return {
      result: { entries: [], wallet, replay: false },
      change: change(accountId, wallet, 0, -total),
    };
  });
  return finish(out);
};

export interface AdjustInput {
  accountId: Types.ObjectId | string;
  direction: 'credit' | 'debit';
  amountMicros: number;
  reason: string;
  createdBy: Types.ObjectId | string;
  idempotencyKey: string;
  /** Debit below the available balance (rare correction). */
  allowNegative?: boolean;
}

/** Superadmin correction (credit or debit). Not counted in monthly spend. */
export const adjust = async (input: AdjustInput): Promise<EngineResult> => {
  if (input.direction === 'credit') {
    return credit({
      accountId: input.accountId,
      type: 'adjustment',
      amountMicros: input.amountMicros,
      ref: { type: 'manual', id: input.idempotencyKey.slice(0, 100) },
      idempotencyKey: input.idempotencyKey,
      note: input.reason,
      createdBy: input.createdBy,
    });
  }
  const accountId = oid(input.accountId);
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Adjustment must be positive');
  await getOrCreateWallet(accountId);
  return raceSafe(accountId, input.idempotencyKey, async () => {
    const out = await run(accountId, async (session) => {
      const existing = await findByKey(accountId, input.idempotencyKey, session);
      if (existing) return replay(accountId, [existing], session);
      const month = await accountMonth(accountId, session);
      const rule = { useCreditLimit: false, month };
      const wallet = await updateWallet(
        accountId,
        session,
        moneyPipeline(month, { balance: -amount }),
        input.allowNegative ? undefined : canSpend(amount, rule),
      );
      if (!wallet) return insufficient(accountId, amount, session, rule);
      const entry = await insertRow(session, {
        accountId,
        type: 'adjustment',
        direction: 'debit',
        status: 'captured',
        amountMicros: amount,
        balanceAfterMicros: wallet.balanceMicros,
        ref: { type: 'manual', id: input.idempotencyKey.slice(0, 100) },
        idempotencyKey: input.idempotencyKey,
        note: input.reason,
        createdBy: oid(input.createdBy),
      });
      return {
        result: { entries: [entry], wallet, replay: false },
        change: change(accountId, wallet, -amount, 0),
      };
    });
    return finish(out);
  });
};

// ───────────────────────────── transfers ─────────────────────────────

export interface TransferInput {
  fromAccountId: Types.ObjectId | string;
  toAccountId: Types.ObjectId | string;
  amountMicros: number;
  /** One id for both rows (`ref.id`); a retry with the same id replays. */
  transferId: string;
  note?: string | null;
  createdBy?: Types.ObjectId | string | null;
}

export interface TransferResult {
  out: LedgerEntryDoc;
  in: LedgerEntryDoc;
  from: WalletDoc;
  to: WalletDoc;
  replay: boolean;
}

/**
 * Phase 19: moves credit from one wallet to another (reseller → customer, or back) in ONE
 * transaction: a `credit_transfer_out` row on the payer and a `credit_transfer_in` row on the
 * receiver, both `ref: { type: 'credit_transfer', id: transferId }`. Both wallets are locked
 * in ascending id order (no deadlock between two opposite transfers). The payer can only
 * spend its available balance (no credit limit).
 */
export const transferCredit = async (input: TransferInput): Promise<TransferResult> => {
  const from = oid(input.fromAccountId);
  const to = oid(input.toAccountId);
  if (from.equals(to)) throw new RangeError('Transfer needs two wallets');
  const amount = assertMicros(input.amountMicros);
  if (amount <= 0) throw new RangeError('Transfer must be positive');
  await getOrCreateWallet(from);
  await getOrCreateWallet(to);
  const keyOut = `transfer:${input.transferId}:out`;
  const keyIn = `transfer:${input.transferId}:in`;
  const ref = { type: 'credit_transfer' as const, id: input.transferId.slice(0, 100) };
  const [first, second] = from.toString() < to.toString() ? [from, to] : [to, from];
  const replayed = async (): Promise<TransferResult | null> => {
    const [o, i] = await Promise.all([findByKey(from, keyOut), findByKey(to, keyIn)]);
    if (!o || !i) return null;
    const [wf, wt] = await Promise.all([
      WalletModel.findOne({ accountId: from }).lean<WalletDoc>(),
      WalletModel.findOne({ accountId: to }).lean<WalletDoc>(),
    ]);
    if (!wf || !wt) throw new Error('wallet missing');
    return { out: o, in: i, from: wf, to: wt, replay: true };
  };
  const before = await replayed();
  if (before) return before;
  try {
    const result = await inWalletOrder(first, () =>
      inWalletOrder(second, () =>
        withWalletLock(first.toString(), () =>
          withWalletLock(second.toString(), () =>
            withTransaction(async (session) => {
              const existing = await findByKey(from, keyOut, session);
              if (existing) return null;
              const [monthFrom, monthTo] = await Promise.all([
                accountMonth(from, session),
                accountMonth(to, session),
              ]);
              const rule = { useCreditLimit: false, month: monthFrom };
              const wFrom = await updateWallet(
                from,
                session,
                moneyPipeline(monthFrom, { balance: -amount }),
                canSpend(amount, rule),
              );
              if (!wFrom) return insufficient(from, amount, session, rule);
              const wTo = await updateWallet(
                to,
                session,
                moneyPipeline(monthTo, { balance: amount }),
              );
              if (!wTo) throw new NotFoundError('Wallet not found');
              const common = {
                status: 'captured' as const,
                amountMicros: amount,
                ref,
                note: input.note ?? null,
                createdBy: input.createdBy ? oid(input.createdBy) : null,
              };
              const rowOut = await insertRow(session, {
                ...common,
                accountId: from,
                type: 'credit_transfer_out',
                direction: 'debit',
                balanceAfterMicros: wFrom.balanceMicros,
                idempotencyKey: keyOut,
              });
              const rowIn = await insertRow(session, {
                ...common,
                accountId: to,
                type: 'credit_transfer_in',
                direction: 'credit',
                balanceAfterMicros: wTo.balanceMicros,
                idempotencyKey: keyIn,
              });
              return { out: rowOut, in: rowIn, from: wFrom, to: wTo, replay: false };
            }),
          ),
        ),
      ),
    );
    if (!result) return (await replayed()) as TransferResult;
    await publishWalletChange(change(from, result.from, -amount, 0));
    await publishWalletChange(change(to, result.to, amount, 0));
    return result;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const again = await replayed();
    if (!again) throw err;
    return again;
  }
};
