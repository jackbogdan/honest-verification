/**
 * Tier 3 Pure Shrinking Property-Based Tests for `src/lease-token.ts`.
 *
 * Strictly pure, zero I/O, zero mocks, zero Node filesystem/network imports:
 * shares the SplitMix64 PRNG, shrinker, and `sim1_...` replay tokens via
 * `tests/sim/lib/pbt.ts` while passing `scripts/test-census.mjs` cleanly.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mintLeaseToken, verifyLeaseToken, type LeaseTokenPayload } from '../../src/lease-token.ts';
import { forAll, verifyPropertyCatchesBug } from '../sim/lib/pbt.ts';

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-_';

interface TokenCase {
  payload: LeaseTokenPayload;
  secret: string;
  otherSecret: string;
  tamperCharIdx: number;
  epochDelta: number;
}

function generateTokenCase(chooser: Parameters<Parameters<typeof forAll<TokenCase>>[0]['generate']>[0]): TokenCase {
  const jobId = `job_${chooser.string(1, 16, ID_ALPHABET, 'jobId')}`;
  const workerId = `w_${chooser.string(1, 16, ID_ALPHABET, 'workerId')}`;
  const epoch = chooser.int(1, 100_000, 'epoch');
  const secret = chooser.string(4, 32, ID_ALPHABET, 'secret');
  let otherSecret = chooser.string(4, 32, ID_ALPHABET, 'otherSecret');
  if (otherSecret === secret) {
    otherSecret = `${otherSecret}x`;
  }
  const tamperCharIdx = chooser.int(0, 64, 'tamperIdx');
  const epochDelta = chooser.int(1, 100, 'epochDelta');
  return {
    payload: { jobId, workerId, epoch },
    secret,
    otherSecret,
    tamperCharIdx,
    epochDelta,
  };
}

test('Tier 3 PBT: mintLeaseToken / verifyLeaseToken round-trip across arbitrary payloads & secrets', () => {
  const report = forAll({
    name: 'lease-token-roundtrip',
    iterations: 250,
    generate: generateTokenCase,
    property({ payload, secret }, { assert: propAssert }) {
      const token = mintLeaseToken(payload, secret);
      const parts = token.split('.');
      propAssert('token-format', parts.length === 3 && parts[0] === 'v1', `malformed token: ${token}`);
      const verified = verifyLeaseToken(token, secret);
      propAssert(
        'roundtrip-equality',
        verified !== null &&
          verified.jobId === payload.jobId &&
          verified.workerId === payload.workerId &&
          verified.epoch === payload.epoch,
        'verified payload did not match minted payload',
      );
    },
  });
  assert.equal(report.iterationsRun, 250);
});

test('Tier 3 PBT: tampered payload, flipped signature, or wrong secret is always rejected', () => {
  const report = forAll({
    name: 'lease-token-tamper-rejection',
    iterations: 250,
    generate: generateTokenCase,
    property({ payload, secret, otherSecret, tamperCharIdx, epochDelta }, { assert: propAssert }) {
      const token = mintLeaseToken(payload, secret);
      const [version, encoded, sig] = token.split('.');

      // Wrong secret must always reject
      propAssert('wrong-secret-rejected', verifyLeaseToken(token, otherSecret) === null);

      // Single-character signature flip must always reject
      const pos = tamperCharIdx % sig!.length;
      const replacement = sig![pos] === 'a' ? 'b' : 'a';
      const badSig = `${sig!.slice(0, pos)}${replacement}${sig!.slice(pos + 1)}`;
      propAssert('flipped-sig-rejected', verifyLeaseToken(`${version}.${encoded}.${badSig}`, secret) === null);

      // Cross-epoch signature splice (payload from newer epoch + signature from older epoch) must reject
      const newerToken = mintLeaseToken(
        { ...payload, epoch: payload.epoch + epochDelta },
        secret,
      );
      const [, newerEncoded] = newerToken.split('.');
      propAssert(
        'spliced-payload-rejected',
        verifyLeaseToken(`${version}.${newerEncoded}.${sig}`, secret) === null,
      );
    },
  });
  assert.equal(report.iterationsRun, 250);
});

test('Tier 3 PBT: epoch monotonicity and uniqueness across distinct leases', () => {
  const report = forAll({
    name: 'lease-token-epoch-monotonicity',
    iterations: 250,
    generate: generateTokenCase,
    property({ payload, secret, epochDelta }, { assert: propAssert }) {
      const olderToken = mintLeaseToken(payload, secret);
      const newerToken = mintLeaseToken(
        { ...payload, epoch: payload.epoch + epochDelta },
        secret,
      );
      propAssert('distinct-tokens', olderToken !== newerToken);

      const olderVerified = verifyLeaseToken(olderToken, secret);
      const newerVerified = verifyLeaseToken(newerToken, secret);
      propAssert('both-verify', olderVerified !== null && newerVerified !== null);
      propAssert(
        'epoch-monotonic',
        newerVerified.epoch > olderVerified.epoch &&
          newerVerified.epoch - olderVerified.epoch === epochDelta,
      );
    },
  });
  assert.equal(report.iterationsRun, 250);
});

test('Tier 3 PBT planted bug: verifies shrinking & exact sim1_ replay catch signature truncation', () => {
  // Planted bug: verifier truncates signature comparison after first 16 chars
  const buggyVerify = (token: string, secret: string): LeaseTokenPayload | null => {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const real = verifyLeaseToken(token, secret);
    if (real) return real;
    // Simulate a buggy verifier that accepts any token whose signature shares the first 16 chars
    const decoded = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as LeaseTokenPayload;
    const expected = mintLeaseToken(decoded, secret).split('.')[2]!;
    if (parts[2]!.slice(0, 16) === expected.slice(0, 16)) {
      return decoded;
    }
    return null;
  };

  const caught = verifyPropertyCatchesBug({
    bugName: 'truncated-hmac-comparison',
    name: 'lease-token-full-hmac-check',
    iterations: 200,
    expectedFailureId: 'assert:tail-tamper-rejected',
    generate: generateTokenCase,
    property({ payload, secret }, { assert: propAssert }) {
      const token = mintLeaseToken(payload, secret);
      const [version, encoded, sig] = token.split('.');
      const last = sig![sig!.length - 1] === 'a' ? 'b' : 'a';
      const tailFlipped = `${version}.${encoded}.${sig!.slice(0, -1)}${last}`;
      propAssert('tail-tamper-rejected', buggyVerify(tailFlipped, secret) === null);
    },
  });

  assert.equal(caught.failureId, 'assert:tail-tamper-rejected');
  assert.ok(caught.replayToken.startsWith('sim1_'));
  // Parameter shrinking should shrink epoch down to 1 and lengths down to their minimums
  assert.equal(caught.shrunkValue.payload.epoch, 1);
  assert.equal(caught.shrunkValue.payload.jobId.length, 'job_'.length + 1);
  assert.equal(caught.shrunkValue.payload.workerId.length, 'w_'.length + 1);
});
