import assert from 'node:assert/strict';
import test from 'node:test';
import { mintLeaseToken, verifyLeaseToken } from '../../src/lease-token.ts';

const SECRET = 'unit-test-hmac-secret-key';

test('Tier 3 pure crypto: mintLeaseToken and verifyLeaseToken round-trip cleanly', () => {
  const token = mintLeaseToken({ jobId: 'job_42', workerId: 'worker-a', epoch: 3 }, SECRET);
  const verified = verifyLeaseToken(token, SECRET);
  assert.deepEqual(verified, { jobId: 'job_42', workerId: 'worker-a', epoch: 3 });
});

test('Tier 3 pure crypto: tampered payload or signature is rejected', () => {
  const token = mintLeaseToken({ jobId: 'job_42', workerId: 'worker-a', epoch: 3 }, SECRET);
  const [version, encoded, sig] = token.split('.');

  const forgedPayload = Buffer.from(
    JSON.stringify({ jobId: 'job_42', workerId: 'worker-b', epoch: 3 }),
    'utf8',
  ).toString('base64url');
  assert.equal(verifyLeaseToken(`${version}.${forgedPayload}.${sig}`, SECRET), null);

  const flippedSig = sig.slice(0, -1) + (sig.endsWith('a') ? 'b' : 'a');
  assert.equal(verifyLeaseToken(`${version}.${encoded}.${flippedSig}`, SECRET), null);
  assert.equal(verifyLeaseToken(token, 'wrong-secret'), null);
});

test('Tier 3 pure crypto: invalid payloads throw on mint and malformed tokens return null', () => {
  assert.throws(() => mintLeaseToken({ jobId: '', workerId: 'w1', epoch: 1 }, SECRET));
  assert.throws(() => mintLeaseToken({ jobId: 'j1', workerId: 'w1', epoch: 0 }, SECRET));
  assert.throws(() => mintLeaseToken({ jobId: 'j1', workerId: 'w1', epoch: 1 }, ''));

  assert.equal(verifyLeaseToken('', SECRET), null);
  assert.equal(verifyLeaseToken('v2.abc.def', SECRET), null);
  assert.equal(verifyLeaseToken('not-a-token', SECRET), null);
});
