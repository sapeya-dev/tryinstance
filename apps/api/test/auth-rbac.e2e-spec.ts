import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createE2eApp } from './e2e-helper';

describe('Auth, Session & RBAC (E2E)', () => {
  let app: INestApplication;
  let mockPrisma: any;
  const origNodeEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    const ctx = await createE2eApp();
    app = ctx.app;
    mockPrisma = ctx.mockPrisma;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockPrisma.session.findUnique.mockReset().mockResolvedValue(null);
    mockPrisma.$queryRaw.mockReset().mockResolvedValue([{ '?column?': 1 }]);
  });

  afterEach(() => {
    process.env.NODE_ENV = origNodeEnv;
  });

  it('allows @Public() /api/health and returns 503 when DB check fails', async () => {
    const okRes = await request(app.getHttpServer()).get('/api/health');
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe('ok');

    mockPrisma.user.findFirst.mockRejectedValueOnce(new Error('pg down'));
    const failRes = await request(app.getHttpServer()).get('/api/health');
    expect(failRes.status).toBe(503);
  });

  it('rejects unauthenticated requests to protected routes with 401', async () => {
    const res = await request(app.getHttpServer()).get('/api/webhooks');
    expect(res.status).toBe(401);
  });

  it('authenticates via x-session-token and enforces @Roles RBAC', async () => {
    const viewerSession = {
      sessionToken: 'tok_viewer',
      expires: new Date(Date.now() + 60_000),
      user: {
        id: 'u_viewer',
        email: 'viewer@acme.com',
        role: 'VIEWER',
        companyId: 'comp_1',
        company: { id: 'comp_1', name: 'Acme' },
        ownedCompanies: [],
      },
    };
    mockPrisma.session.findUnique.mockResolvedValueOnce(viewerSession);

    const forbidden = await request(app.getHttpServer())
      .post('/api/webhooks')
      .set('x-session-token', 'tok_viewer')
      .send({ url: 'https://example.com/hook', events: ['lead.captured'] });
    expect(forbidden.status).toBe(403);
  });
});
