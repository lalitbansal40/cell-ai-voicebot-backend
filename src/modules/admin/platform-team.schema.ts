import { registry } from '../../shared/openapi/registry';
import { bearer, errors, noContentResponse, ok } from '../../shared/openapi/responses';
import { z } from '../../shared/openapi/zod';
import { ObjectIdSchema } from '../../shared/validation/schemas';
import { EmailSchema } from '../auth/auth.schema';

/** A platform team member (staff) who signs in at once with this password. */
export const AddPlatformMemberBody = z.strictObject({
  name: z.string().trim().min(1).max(80).openapi({ example: 'Ravi Kumar' }),
  email: EmailSchema,
  password: z.string().min(1).max(200),
});
export const UpdatePlatformMemberBody = z
  .strictObject({
    name: z.string().trim().min(1).max(80).optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .refine((b) => b.name !== undefined || b.status !== undefined, {
    message: 'Change the name or the status',
  });
export const PlatformMemberPasswordBody = z.strictObject({ password: z.string().min(1).max(200) });
export const PlatformMemberParams = z.strictObject({ id: ObjectIdSchema });

export const PlatformMemberSchema = registry.register(
  'PlatformMember',
  z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    platformRole: z.enum(['superadmin', 'staff']).openapi({
      description: '`staff` = Admin → Accounts only (list, add, view, login-as view / act)',
    }),
    status: z.enum(['active', 'disabled']),
    lastLoginAt: z.string().nullable(),
    accountsCreated: z.number().int().openapi({ description: 'Accounts this person added' }),
    createdAt: z.string(),
  }),
);

const tags = ['Superadmin'];
const json = <T extends z.ZodType>(schema: T) => ({
  body: { content: { 'application/json': { schema } } },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/admin/platform-team',
  tags,
  summary: 'Platform team: superadmins and staff (superadmin)',
  security: bearer,
  responses: {
    200: ok(z.array(PlatformMemberSchema)),
    401: errors[401],
    403: errors[403],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/platform-team',
  tags,
  summary: 'Add a platform team member (staff) with a password (superadmin)',
  security: bearer,
  request: json(AddPlatformMemberBody),
  responses: {
    201: ok(PlatformMemberSchema),
    401: errors[401],
    403: errors[403],
    409: errors[409],
    422: errors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/admin/platform-team/{id}',
  tags,
  summary: 'Rename, disable or enable a team member; disabling ends their sessions (superadmin)',
  security: bearer,
  request: { params: PlatformMemberParams, ...json(UpdatePlatformMemberBody) },
  responses: {
    200: ok(PlatformMemberSchema),
    401: errors[401],
    403: errors[403],
    404: errors[404],
    422: errors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/platform-team/{id}/password',
  tags,
  summary: "Set a team member's password; their sessions end (superadmin)",
  security: bearer,
  request: { params: PlatformMemberParams, ...json(PlatformMemberPasswordBody) },
  responses: {
    204: noContentResponse,
    401: errors[401],
    403: errors[403],
    404: errors[404],
    422: errors[422],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/v1/admin/platform-team/{id}',
  tags,
  summary: 'Remove a team member; their sessions end (superadmin)',
  security: bearer,
  request: { params: PlatformMemberParams },
  responses: {
    204: noContentResponse,
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
  },
});
