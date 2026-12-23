import type { WhatsAppChannelDoc } from '../../db/models/whatsapp-channel.model';
import { AppError } from '../../shared/errors/app-error';

/**
 * JS: a Joint Solution number may only send (and call) while Pinnacle's credit line is
 * attached — not while it waits to be shared, is paused by support or failed. Numbers from
 * before (`via` null), BSP numbers, managed and customer-pays numbers are never refused here.
 */
export const creditLineInactive = (
  channel: Pick<WhatsAppChannelDoc, 'creditLine'> | null | undefined,
): boolean =>
  channel?.creditLine?.via === 'pinnacle_joint' && channel.creditLine.status !== 'attached';

/** The words a refused send carries (`WA_CREDIT_LINE_INACTIVE`, failed message reason). */
export const CREDIT_LINE_INACTIVE_TEXT = 'WhatsApp billing for this number is not active.';

/** Throws `409 WA_CREDIT_LINE_INACTIVE` for a Joint Solution number without an active line. */
export const assertCreditLineActive = (
  channel: Pick<WhatsAppChannelDoc, 'creditLine'> | null | undefined,
): void => {
  if (creditLineInactive(channel)) throw new AppError('WA_CREDIT_LINE_INACTIVE');
};
