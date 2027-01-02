import { z } from 'zod';
type ID = string;
type Mode = 'register_device' | 'add_edge';
export type Call = {
  request_id: ID;
  account_generation: number | null;
  action:
    | { op: 'state' | 'init' | 'reset' | 'pickShare' | 'inbox' }
    | { op: 'offer'; pairMode: Mode }
    | { op: 'claim'; code: string }
    | { op: 'decide'; pair: ID; match: boolean }
    | { op: 'publish' | 'update' | 'stop' | 'cancel'; id: ID }
    | { op: 'openLocal'; exportId: ID }
    | {
        op: 'list' | 'fetch';
        peer: ID;
        share: ID;
        ver: number;
        entry: ID;
        cursor?: number;
      }
    | {
        op: 'preview_open';
        deviceId: ID;
        shareId: ID;
        relPath: string;
        kind: 'text';
      }
    | { op: 'preview_heartbeat' | 'preview_close'; previewId: ID }
    | {
        op: 'export';
        id: ID;
        mode: 'ask' | 'both' | 'cancel' | 'confirmUnmarked';
      }
    | { op: 'preview_open_image'; deviceId: ID; shareId: ID; relPath: string }
    | { op: 'revokeEdge'; pairingId: ID; edgeGen: number }
    | { op: 'revokeDevice'; deviceId: ID };
};

export type Action = Call['action'];
const id = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
  n = z.int().nonnegative(),
  s = z.string(),
  b = z.boolean(),
  obj = z.strictObject;
const err = z.enum([
  'AUTH',
  'ACCOUNT_CHANGED',
  'CODE_INVALID',
  'CODE_EXPIRED',
  'CODE_USED',
  'MISMATCH',
  'PROOF_INVALID',
  'REVOKED',
  'CIRCLE_EXISTS',
  'KEY_LOST',
  'MODE_CONFLICT',
  'FACTOR_PENDING',
  'FACTOR_EXPIRED',
  'UNSUPPORTED_TIER',
  'OFFLINE',
  'UNAVAILABLE',
  'NO_SPACE',
  'SOURCE_CHANGED',
  'IO',
  'PRIVATE_ROOT',
  'STALE',
  'ALL_EXCLUDED',
  'PREVIEW_LIMIT',
  'LIMIT',
  'UNSUPPORTED',
  'CLOUD_ONLY',
  'LEASE_EXPIRED',
  'EXISTS',
  'HASH',
  'CHANGED',
  'EXECUTABLE',
  'BROKEN',
  'TICKET_USED',
  'WRONG_NODE',
  'TICKET_EXPIRED',
  'QUOTA',
  'BUSY',
  'RATE',
  'BAD_INPUT',
  'INTENT_CONFLICT',
  'NOT_FOUND',
  'CANCELLED',
  'NOT_READY',
  'CLOSING',
  'CLOSED',
  'SETTLE_CONFLICT',
  'CURSOR_EXPIRED',
  'PUBLISH_CONFLICT',
  'MOTW_FAILED',
  'MOTW_UNAVAILABLE',
  'UNKNOWN',
  'ACCOUNT_GEN_STALE',
  'INVALID_SETTLEMENT_BYTES',
  'ALREADY_REAPED',
  'SETTLEMENT_MISMATCH',
]);
export type Err = z.infer<typeof err>;
const share = obj({
  shareId: id,
  name: s.nullable(),
  rootLabel: s.nullable(),
  ver: n,
  fileCount: n.nullable(),
  totalBytes: n.nullable(),
  status: z.enum(['live', 'building', 'stopped', 'pending_sync', 'conflict', 'unavailable']),
  updatedAtMs: n,
});
const device = obj({
  deviceId: id,
  name: s,
  platform: s,
  online: b,
  trustStatus: z.enum(['self', 'paired', 'pending', 'revoked', 'unverified']),
  pairCount: n,
  lastSeenMs: n.nullable(),
  shares: share.array(),
});
const quota = obj({
  usedBytes: n,
  heldBytes: n,
  limitBytes: n,
  actualChargedBytes: n,
  abnormalCapSettledBytes: n,
  abnormalHoldCount: n,
  resetAtMs: n,
});
const transfer = obj({
  transferId: id,
  deviceId: id,
  direction: z.enum(['send', 'receive']),
  shareId: id,
  shareVer: n,
  relPath: s.nullable(),
  state: z.enum([
    'reserved',
    'active',
    'closing',
    'expired_reaping',
    'settled',
    'expired_settled',
    'aborted_settled',
  ]),
  bytesDone: n,
  bytesTotal: n.nullable(),
  errorCode: err.nullable(),
});
const pairing = obj({
  pairingId: id,
  pairMode: z.enum(['register_device', 'add_edge']),
  state: z.enum([
    'offered',
    'claimed',
    'compare',
    'one_confirmed',
    'active',
    'already_paired',
    'expired',
    'rejected',
    'cancelled',
  ]),
  code: s.nullable(),
  sasHex: s.regex(/^[0-9a-f]{32}$/).nullable(),
  sasConfirmed: b,
  expiresAtMs: n,
  oldConfirmed: b,
  candidateConfirmed: b,
});
const preview = obj({
  previewId: id,
  deviceId: id,
  transferId: id,
  shareId: id,
  shareVer: n,
  relPath: s,
  kind: z.enum(['text', 'image']),
  leaseExpiresAtMs: n,
});
const opened = z.union([
  preview.extend({ kind: z.literal('text'), payload: s }),
  preview.extend({
    kind: z.literal('image'),
    payload: obj({
      width: z.int().positive().max(4096),
      height: z.int().positive().max(4096),
      oneTimeClaimToken: s.regex(/^[A-Za-z0-9_-]{43}$/),
    }),
  }),
]);
const view = obj({
  stateEpoch: n,
  devices: device.array(),
  edges: obj({
    pairingId: id,
    peerDeviceId: id,
    edgeGen: n,
    status: z.enum(['active', 'revoked']),
    pinReady: b,
  }).array(),
  quota: quota.nullable(),
  transfers: transfer.array(),
  pairings: pairing.array(),
  previews: preview.array(),
  items: obj({
    id,
    name: s,
    size: n,
    state: z.enum(['checking', 'ready', 'changed']),
    exportId: id.nullable(),
  }).array(),
});
export const states = {
  S0: ['', 'loc', 'acct', 'switched', 'account_switched'],
  S1: ['', 'code', 'confirm', 'expired', 'used', 'mismatch', 'revoked'],
  S3: ['', 'relay', 'offline', 'reconnect'],
  S4: ['', 'excl', 'on', 'gen', 'space', 'fail', 'revoked', 'allout', 'stopped'],
  S5: ['', 'doc', 'img', 'limit', 'unsup', 'cloud', 'offline', 'revoked'],
  S6: ['', 'checking', 'export', 'conflict', 'changed', 'exe'],
};
export const result = obj({
  request_id: id.nullable(),
  account_generation: z.int().positive(),
  seq: n,
  scene: z.enum(['S0', 'S1', 'S3', 'S4', 'S5', 'S6']),
  neg: s,
  code: z.union([z.literal('OK'), err]),
  data: view,
  detail: z
    .discriminatedUnion('kind', [
      obj({ kind: z.literal('opened'), value: opened }),
      obj({ kind: z.literal('renewed'), previewId: id, leaseExpiresAtMs: n }),
      obj({ kind: z.literal('share'), id, ver: n, counts: z.record(s, n) }),
      obj({
        kind: z.literal('tree'),
        items: obj({
          id,
          name: s,
          size: n,
          kind: s,
          excluded: s.optional(),
        }).array(),
        next: n.nullable(),
      }),
      obj({ kind: z.literal('job'), id, done: n, total: n }),
    ])
    .nullable(),
}).refine((f) => states[f.scene].includes(f.neg) || (f.neg === '' && f.code !== 'OK'));
export type ImageChunk = {
  previewId: string;
  index: number;
  rgba: number[];
  last: boolean;
};
export type Share = z.infer<typeof share>;
export type Device = z.infer<typeof device>;
export type Quota = z.infer<typeof quota>;
export type Transfer = z.infer<typeof transfer>;
export type Pairing = z.infer<typeof pairing>;
export type Preview = z.infer<typeof preview>;
export type Opened = z.infer<typeof opened>;
export type View = z.infer<typeof view>;
export type Result = z.infer<typeof result>;
