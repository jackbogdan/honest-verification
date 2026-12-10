import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canApprove, canCancel, canClaimLease, type Role } from '../../src/policy.ts';
import { transition, type JobAction, type JobState, type TransitionResult } from '../../src/state-machine.ts';

interface PolicyVector {
  actorId: string;
  role: Role;
  requestedBy: string;
  expectedCanApprove: boolean;
  expectedCanCancel: boolean;
  expectedCanClaimLease: boolean;
}

interface TransitionVector {
  name: string;
  state: JobState;
  action: JobAction;
  expected: TransitionResult;
}

interface ConformanceBundle {
  schema: string;
  leanLibrary: string;
  toolchain: string;
  policyVectors: PolicyVector[];
  transitionVectors: TransitionVector[];
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VECTORS_PATH = path.join(REPO_ROOT, 'formal', 'vectors', 'job-lease.json');
const bundle = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8')) as ConformanceBundle;

test(`Lean conformance bundle metadata (${bundle.leanLibrary} / ${bundle.toolchain})`, () => {
  assert.equal(bundle.schema, 'honest-verification.conformance.v1');
  assert.ok(bundle.policyVectors.length >= 12, 'expected full policy matrix vectors');
  assert.ok(bundle.transitionVectors.length >= 30, 'expected full state-transition vectors');
});

test('Zero-mock Lean conformance: policy guards match JobLeaseFormal.Model', () => {
  for (const vec of bundle.policyVectors) {
    assert.equal(
      canApprove(vec.actorId, vec.role, vec.requestedBy),
      vec.expectedCanApprove,
      `canApprove mismatch for actor=${JSON.stringify(vec.actorId)} role=${vec.role} requestedBy=${vec.requestedBy}`,
    );
    assert.equal(
      canCancel(vec.actorId, vec.role, vec.requestedBy),
      vec.expectedCanCancel,
      `canCancel mismatch for actor=${JSON.stringify(vec.actorId)} role=${vec.role} requestedBy=${vec.requestedBy}`,
    );
    assert.equal(
      canClaimLease(vec.role),
      vec.expectedCanClaimLease,
      `canClaimLease mismatch for role=${vec.role}`,
    );
  }
});

test('Zero-mock Lean conformance: every state transition matches JobLeaseFormal.step', () => {
  for (const vec of bundle.transitionVectors) {
    const actual = transition(vec.state, vec.action);
    assert.deepEqual(
      actual,
      vec.expected,
      `Transition drift detected on vector '${vec.name}': TypeScript implementation diverged from Lean 4 model`,
    );
  }
});
