import { Types } from 'mongoose';

import {
  isMetaApiError,
  type MetaBusinessProfile,
  type MetaBusinessProfileUpdate,
  type MetaClient,
} from '../../core/meta';
import {
  WhatsAppChannelModel,
  type WhatsAppChannelDoc,
} from '../../db/models/whatsapp-channel.model';
import { AppError, NotFoundError, ValidationError } from '../../shared/errors/app-error';

import { auditChannel, markNeedsReconnect, type WaActor } from './channel-status';
import { clientFor, isPinnacle, openSecret, type WhatsAppContext } from './context';
import { metaApiError } from './errors';

const CACHE_SEC = 300;
const cacheKey = (channelId: string) => `wa-profile-${channelId}`;

/** The Meta scope a token needs to read / write a number's business profile. */
const PROFILE_SCOPE = 'whatsapp_business_management';

interface ProfileRoute {
  api: MetaClient;
  token: string;
  /** true = our Meta app's token on a managed number (not the channel's own key). */
  viaMeta: boolean;
}

/**
 * Where a number's profile calls go. Pinnacle has no business profile route
 * (`GET /v3/business/{phone}/whatsapp_business_profile` → "Route … not found"), so a managed
 * number with our Meta app's token saved (Meta calling, both WhatsApp scopes) reads and
 * writes its profile and photo over Meta Graph. Every other number: `clientFor`.
 */
export const profileRouteOf = (
  ctx: Pick<WhatsAppContext, 'meta' | 'pinnacle' | 'key'>,
  channel: Pick<WhatsAppChannelDoc, 'provider' | 'metaCalling'>,
  channelToken: string,
): ProfileRoute => {
  const sealed = channel.metaCalling?.tokenSealed;
  if (isPinnacle(channel) && sealed && channel.metaCalling?.scopes.includes(PROFILE_SCOPE)) {
    try {
      // meta-only: our app's token on the managed number (its WABA, verified at enable)
      return { api: ctx.meta, token: openSecret(ctx, sealed), viaMeta: true };
    } catch {
      // unreadable token → the partner, as before
    }
  }
  return { api: clientFor(ctx, channel), token: channelToken, viaMeta: false };
};

const access = async (ctx: WhatsAppContext, accountId: Types.ObjectId, channelId: string) => {
  const channel = await WhatsAppChannelModel.findOne({
    _id: new Types.ObjectId(channelId),
    accountId,
  })
    .select('+tokenSealed +metaCalling.tokenSealed')
    .lean<WhatsAppChannelDoc>();
  if (!channel) throw new NotFoundError('WhatsApp number not found');
  if (
    !channel.tokenSealed ||
    !channel.phoneNumberId ||
    !['connected', 'restricted'].includes(channel.status)
  ) {
    throw new AppError('WHATSAPP_CHANNEL_NOT_READY');
  }
  return {
    channel,
    route: profileRouteOf(ctx, channel, openSecret(ctx, channel.tokenSealed)),
    phoneNumberId: channel.phoneNumberId,
  };
};

const metaCall = async <T>(
  ctx: WhatsAppContext,
  channel: WhatsAppChannelDoc,
  route: ProfileRoute,
  fn: (api: MetaClient, token: string) => Promise<T>,
  op: string,
) => {
  try {
    return await fn(route.api, route.token);
  } catch (err) {
    if (isMetaApiError(err)) {
      // our Meta token failing says nothing about the number's own (partner) key
      if (err.tokenInvalid && !route.viaMeta) await markNeedsReconnect(ctx, channel);
      // Meta's / the partner's own words reach the panel (they were hidden behind "code N")
      throw metaApiError(err, op);
    }
    throw err;
  }
};

/** Business profile of a number (cached 5 min). */
export const getBusinessProfile = async (
  ctx: WhatsAppContext,
  accountId: Types.ObjectId,
  channelId: string,
): Promise<MetaBusinessProfile> => {
  const cached = await ctx.redis.get(cacheKey(channelId));
  const { channel, route, phoneNumberId } = await access(ctx, accountId, channelId);
  if (cached) return JSON.parse(cached) as MetaBusinessProfile;
  const profile = await metaCall(
    ctx,
    channel,
    route,
    (api, token) => api.getBusinessProfile(token, phoneNumberId),
    'profile_get',
  );
  await ctx.redis.set(cacheKey(channelId), JSON.stringify(profile), 'EX', CACHE_SEC);
  return profile;
};

/** Updates the profile (owners / admins); audit names the changed fields only. */
export const updateBusinessProfile = async (
  ctx: WhatsAppContext,
  accountId: Types.ObjectId,
  channelId: string,
  fields: MetaBusinessProfileUpdate,
  actor: WaActor,
): Promise<MetaBusinessProfile> => {
  const { channel, route, phoneNumberId } = await access(ctx, accountId, channelId);
  await metaCall(
    ctx,
    channel,
    route,
    (api, token) => api.updateBusinessProfile(token, phoneNumberId, fields),
    'profile_update',
  );
  await ctx.redis.del(cacheKey(channelId));
  await auditChannel(channel, 'whatsapp.profile_updated', actor, {
    fields: Object.keys(fields).filter((k) => k !== 'profilePictureHandle'),
    photo: Boolean(fields.profilePictureHandle),
  });
  return getBusinessProfile(ctx, accountId, channelId);
};

/** Width × height from a JPEG (SOF marker) or PNG (IHDR) header; null when unreadable. */
export const imageSize = (b: Buffer): { width: number; height: number } | null => {
  if (b.length > 24 && b.toString('latin1', 1, 4) === 'PNG') {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 9 < b.length) {
    if (b[pos] !== 0xff) return null;
    const marker = b[pos + 1] as number;
    const len = b.readUInt16BE(pos + 2);
    // SOF0–SOF15 except DHT (C4), JPG (C8), DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: b.readUInt16BE(pos + 5), width: b.readUInt16BE(pos + 7) };
    }
    pos += 2 + len;
  }
  return null;
};

export const PROFILE_PHOTO = { maxBytes: 5 * 1024 * 1024, minPx: 192, maxPx: 640 } as const;

/** New profile photo: JPEG / PNG, square 192–640 px, ≤ 5 MB → Meta upload handle → profile. */
export const updateProfilePhoto = async (
  ctx: WhatsAppContext,
  accountId: Types.ObjectId,
  channelId: string,
  bytes: Buffer,
  actor: WaActor,
): Promise<MetaBusinessProfile> => {
  if (bytes.length > PROFILE_PHOTO.maxBytes) {
    throw new AppError('WHATSAPP_MEDIA_TOO_LARGE', undefined, [
      { path: 'file', message: `At most ${String(PROFILE_PHOTO.maxBytes)} bytes` },
    ]);
  }
  const png = bytes.toString('latin1', 1, 4) === 'PNG';
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const size = png || jpeg ? imageSize(bytes) : null;
  if (!size) {
    throw new AppError('WHATSAPP_MEDIA_INVALID', undefined, [
      { path: 'file', message: 'not_allowed' },
    ]);
  }
  if (
    size.width !== size.height ||
    size.width < PROFILE_PHOTO.minPx ||
    size.width > PROFILE_PHOTO.maxPx
  ) {
    throw new ValidationError([
      {
        path: 'file',
        message: `The photo must be square, ${String(PROFILE_PHOTO.minPx)}–${String(PROFILE_PHOTO.maxPx)} px`,
      },
    ]);
  }
  const { channel, route } = await access(ctx, accountId, channelId);
  const handle = await metaCall(
    ctx,
    channel,
    route,
    (api, token) => api.uploadProfilePhoto(token, bytes, png ? 'image/png' : 'image/jpeg'),
    'profile_photo',
  );
  return updateBusinessProfile(ctx, accountId, channelId, { profilePictureHandle: handle }, actor);
};
