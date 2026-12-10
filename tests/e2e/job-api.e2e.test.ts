import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createJobServer } from '../../src/server.ts';

async function startRealServer() {
  const server = createJobServer({ secret: 'e2e-real-server-secret' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function postJson(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, any>;
  return { status: res.status, data };
}

test('Tier 1 E2E: full real HTTP job lifecycle with approval guard, lease fencing, and terminal isolation', async () => {
  const srv = await startRealServer();
  try {
    // 1. Health check on real HTTP socket
    const health = await fetch(`${srv.baseUrl}/health`);
    assert.equal(health.status, 200);

    // 2. Submit a new job
    const created = await postJson(`${srv.baseUrl}/jobs`, { name: 'deploy-prod', requestedBy: 'alice' });
    assert.equal(created.status, 201);
    const jobId = created.data.job.id as string;
    assert.equal(created.data.job.status, 'queued');
    assert.equal(created.data.job.epoch, 0);

    // 3. Worker 1 claims lease (epoch 1)
    const claimed = await postJson(`${srv.baseUrl}/jobs/${jobId}/claim`, { actorId: 'worker-1', role: 'worker' });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.job.status, 'running');
    assert.equal(claimed.data.job.epoch, 1);
    const staleToken = claimed.data.leaseToken as string;
    assert.ok(staleToken.startsWith('v1.'));

    // 4. Worker 1 pauses for human approval
    const reqApproval = await postJson(`${srv.baseUrl}/jobs/${jobId}/request-approval`, { leaseToken: staleToken });
    assert.equal(reqApproval.status, 200);
    assert.equal(reqApproval.data.job.status, 'awaiting_approval');

    // 5. Four-eyes separation: viewer and self-approving submitter are blocked (403)
    const viewerApprove = await postJson(`${srv.baseUrl}/jobs/${jobId}/approve`, { actorId: 'eve', role: 'viewer' });
    assert.equal(viewerApprove.status, 403);
    assert.equal(viewerApprove.data.error, 'forbidden_role');

    const selfApprove = await postJson(`${srv.baseUrl}/jobs/${jobId}/approve`, { actorId: 'alice', role: 'approver' });
    assert.equal(selfApprove.status, 403);
    assert.equal(selfApprove.data.error, 'forbidden_role');

    // 6. Distinct approver approves -> resumes running
    const approved = await postJson(`${srv.baseUrl}/jobs/${jobId}/approve`, { actorId: 'bob', role: 'approver' });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.job.status, 'running');
    assert.equal(approved.data.job.approver, 'bob');

    // 7. Worker 2 reclaims lease -> bumps epoch to 2, fencing Worker 1 out
    const reclaimed = await postJson(`${srv.baseUrl}/jobs/${jobId}/reclaim`, { actorId: 'worker-2', role: 'worker' });
    assert.equal(reclaimed.status, 200);
    assert.equal(reclaimed.data.job.epoch, 2);
    assert.equal(reclaimed.data.job.leaseHolder, 'worker-2');
    const currentToken = reclaimed.data.leaseToken as string;

    // 8. Worker 1 attempts late completion with stale epoch-1 token -> fenced (409)
    const staleComplete = await postJson(`${srv.baseUrl}/jobs/${jobId}/complete`, { leaseToken: staleToken });
    assert.equal(staleComplete.status, 409);
    assert.equal(staleComplete.data.error, 'stale_lease');

    // 9. Worker 2 completes with current epoch-2 token -> completed (200)
    const completed = await postJson(`${srv.baseUrl}/jobs/${jobId}/complete`, { leaseToken: currentToken });
    assert.equal(completed.status, 200);
    assert.equal(completed.data.job.status, 'completed');
    assert.equal(completed.data.job.leaseHolder, null);

    // 10. Terminal isolation: cancel after completion is rejected (409)
    const lateCancel = await postJson(`${srv.baseUrl}/jobs/${jobId}/cancel`, { actorId: 'root', role: 'admin' });
    assert.equal(lateCancel.status, 409);
    assert.equal(lateCancel.data.error, 'terminal_state');
  } finally {
    await srv.close();
  }
});

test('Tier 1 E2E: cancelled job cannot be resurrected by a late approval', async () => {
  const srv = await startRealServer();
  try {
    const created = await postJson(`${srv.baseUrl}/jobs`, { name: 'cancel-race', requestedBy: 'alice' });
    const jobId = created.data.job.id as string;

    const claimed = await postJson(`${srv.baseUrl}/jobs/${jobId}/claim`, { actorId: 'worker-1', role: 'worker' });
    const token = claimed.data.leaseToken as string;

    await postJson(`${srv.baseUrl}/jobs/${jobId}/request-approval`, { leaseToken: token });

    const cancelled = await postJson(`${srv.baseUrl}/jobs/${jobId}/cancel`, { actorId: 'alice', role: 'worker' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.job.status, 'cancelled');

    const lateApprove = await postJson(`${srv.baseUrl}/jobs/${jobId}/approve`, { actorId: 'bob', role: 'approver' });
    assert.equal(lateApprove.status, 409);
    assert.equal(lateApprove.data.error, 'terminal_state');
  } finally {
    await srv.close();
  }
});
