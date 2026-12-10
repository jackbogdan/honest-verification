import { createHmac, timingSafeEqual } from 'node:crypto';

export interface LeaseTokenPayload {
  jobId: string;
  workerId: string;
  epoch: number;
}

const TOKEN_VERSION = 'v1';

function encodeSegment(payload: LeaseTokenPayload): string {
  const canonical = JSON.stringify({
    jobId: payload.jobId,
    workerId: payload.workerId,
    epoch: payload.epoch,
  });
  return Buffer.from(canonical, 'utf8').toString('base64url');
}

function signSegment(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${TOKEN_VERSION}.${encodedPayload}`)
    .digest('base64url');
}

/**
 * Pure HMAC-SHA256 lease token minting (Tier 3 pure crypto/encoding domain).
 */
export function mintLeaseToken(payload: LeaseTokenPayload, secret: string): string {
  if (!secret) {
    throw new Error('Lease token secret must be non-empty');
  }
  if (!payload.jobId || !payload.workerId || !Number.isInteger(payload.epoch) || payload.epoch < 1) {
    throw new Error('Invalid lease token payload');
  }
  const encoded = encodeSegment(payload);
  const sig = signSegment(encoded, secret);
  return `${TOKEN_VERSION}.${encoded}.${sig}`;
}

/**
 * Constant-time HMAC-SHA256 lease token verification and decoding.
 */
export function verifyLeaseToken(token: string, secret: string): LeaseTokenPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [version, encoded, providedSig] = parts;
  if (version !== TOKEN_VERSION || !encoded || !providedSig) return null;

  const expectedSig = signSegment(encoded, secret);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as LeaseTokenPayload).jobId !== 'string' ||
      typeof (parsed as LeaseTokenPayload).workerId !== 'string' ||
      !Number.isInteger((parsed as LeaseTokenPayload).epoch) ||
      (parsed as LeaseTokenPayload).epoch < 1
    ) {
      return null;
    }
    const { jobId, workerId, epoch } = parsed as LeaseTokenPayload;
    if (!jobId || !workerId) return null;
    return { jobId, workerId, epoch };
  } catch {
    return null;
  }
}
