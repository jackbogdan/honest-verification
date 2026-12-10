import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { mintLeaseToken, verifyLeaseToken } from './lease-token.ts';
import { isValidRole, type Role } from './policy.ts';
import {
  createInitialJobState,
  transition,
  type JobAction,
  type JobState,
  type TransitionError,
} from './state-machine.ts';

export interface JobRecord extends JobState {
  id: string;
  name: string;
  createdAt: string;
}

export interface JobServerOptions {
  secret?: string;
}

function httpStatusForError(error: TransitionError): number {
  switch (error) {
    case 'forbidden_role':
      return 403;
    case 'invalid_actor':
      return 400;
    case 'stale_lease':
    case 'terminal_state':
    case 'invalid_state':
      return 409;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function extractActor(req: IncomingMessage, body: Record<string, unknown>): { actorId: string; role: Role } | null {
  const actorId = String(body.actorId ?? req.headers['x-actor-id'] ?? '');
  const roleRaw = body.role ?? req.headers['x-actor-role'];
  if (!actorId || !isValidRole(roleRaw)) return null;
  return { actorId, role: roleRaw };
}

export function createJobServer(options: JobServerOptions = {}) {
  const secret = options.secret ?? 'dev-lease-signing-secret';
  const jobs = new Map<string, JobRecord>();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, jobs: jobs.size });
      }

      if (method === 'POST' && url.pathname === '/jobs') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const requestedBy = typeof body.requestedBy === 'string' ? body.requestedBy.trim() : '';
        if (!name || !requestedBy) {
          return sendJson(res, 400, { error: 'name and requestedBy are required' });
        }
        const id = `job_${randomUUID().slice(0, 8)}`;
        const record: JobRecord = {
          id,
          name,
          createdAt: new Date().toISOString(),
          ...createInitialJobState(requestedBy),
        };
        jobs.set(id, record);
        return sendJson(res, 201, { job: record });
      }

      const jobMatch = /^\/jobs\/([^/]+)(?:\/([a-z-]+))?$/.exec(url.pathname);
      if (!jobMatch) {
        return sendJson(res, 404, { error: 'not_found' });
      }

      const [, jobId, op] = jobMatch;
      const existing = jobs.get(jobId);
      if (!existing) {
        return sendJson(res, 404, { error: 'job_not_found' });
      }

      if (method === 'GET' && !op) {
        return sendJson(res, 200, { job: existing });
      }

      if (method !== 'POST' || !op) {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }

      const body = await readJsonBody(req);
      let action: JobAction | null = null;

      if (op === 'claim' || op === 'reclaim') {
        const actor = extractActor(req, body);
        if (!actor) return sendJson(res, 400, { error: 'actorId and valid role required' });
        action = { kind: op, workerId: actor.actorId, role: actor.role };
      } else if (op === 'approve' || op === 'reject' || op === 'cancel') {
        const actor = extractActor(req, body);
        if (!actor) return sendJson(res, 400, { error: 'actorId and valid role required' });
        action = { kind: op, actorId: actor.actorId, role: actor.role };
      } else if (op === 'request-approval' || op === 'complete' || op === 'fail') {
        const token = typeof body.leaseToken === 'string' ? body.leaseToken : '';
        const verified = verifyLeaseToken(token, secret);
        if (!verified || verified.jobId !== jobId) {
          return sendJson(res, 401, { error: 'invalid_lease_token' });
        }
        const kind = op === 'request-approval' ? 'request_approval' : op;
        action = { kind, workerId: verified.workerId, leaseEpoch: verified.epoch };
      } else {
        return sendJson(res, 404, { error: 'unknown_operation' });
      }

      const result = transition(existing, action);
      if (!result.ok) {
        return sendJson(res, httpStatusForError(result.error), { error: result.error, job: existing });
      }

      const updated: JobRecord = {
        ...existing,
        ...result.state,
      };
      jobs.set(jobId, updated);

      if (op === 'claim' || op === 'reclaim') {
        const leaseToken = mintLeaseToken(
          { jobId, workerId: updated.leaseHolder!, epoch: updated.epoch },
          secret,
        );
        return sendJson(res, 200, { job: updated, leaseToken });
      }

      return sendJson(res, 200, { job: updated });
    } catch (error) {
      return sendJson(res, 400, {
        error: 'bad_request',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return server;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  const server = createJobServer({ secret: process.env.LEASE_SECRET });
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Job lease API listening on http://127.0.0.1:${boundPort}`);
  });
}
