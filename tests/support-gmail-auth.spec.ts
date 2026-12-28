import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/firebase/firebase.service', () => ({
  default: { verifyIdToken: vi.fn() },
}));

import { requireAuth } from '../src/middleware/auth.middleware';

function runAuth(method: string, path: string) {
  let calledNext = false;
  let statusCode = 200;
  let jsonBody: any;
  const req: any = { method, path, headers: {}, query: {}, originalUrl: `/api${path}`, ip: '127.0.0.1' };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: any) {
      jsonBody = body;
      return this;
    },
  };
  return requireAuth(req, res, () => {
    calledNext = true;
  }).then(() => ({ calledNext, statusCode, jsonBody }));
}

describe('Support Gmail OAuth route authentication', () => {
  it('allows public GET /support/gmail/oauth/callback from Google redirect', async () => {
    const out = await runAuth('GET', '/support/gmail/oauth/callback');
    expect(out.calledNext).toBe(true);
    expect(out.statusCode).toBe(200);
  });

  it('requires Firebase auth on all other /support/gmail/* endpoints', async () => {
    for (const [method, path] of [
      ['POST', '/support/gmail/oauth/callback'],
      ['GET', '/support/gmail/status'],
      ['GET', '/support/gmail/oauth/url'],
      ['POST', '/support/gmail/sync'],
      ['POST', '/support/gmail/disconnect'],
    ] as const) {
      const out = await runAuth(method, path);
      expect(out.calledNext, `${method} ${path}`).toBe(false);
      expect(out.statusCode, `${method} ${path}`).toBe(401);
      expect(out.jsonBody?.code, `${method} ${path}`).toBe('AUTH_TOKEN_MISSING');
    }
  });
});
