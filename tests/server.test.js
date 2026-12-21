import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import supertest from 'supertest';
import jwt from 'jsonwebtoken';
import CsrfTokens from 'csrf';

// ---------------------------------------------------------------------------
// Environment – must be set before any application modules are imported
// ---------------------------------------------------------------------------

process.env.PORT = '0';               // random port so tests don't clash
process.env.HCS_SSO_JWT_SECRET = 'test-server-jwt-secret';
process.env.SKIP_TURNSTILE = 'true';  // disable CAPTCHA in tests
process.env.HCS_SYNC_API_KEY = 'test-sync-api-key'; // machine-to-machine API key
process.env.HCS_APP_BASE_URL = 'https://app.example.co.uk'; // hcs-app has no built-in address

// ---------------------------------------------------------------------------
// Mocks – hoisted before imports
// ---------------------------------------------------------------------------

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

vi.mock('../src/util/logger.js', () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop };
  return {
    default: { ...child, child: () => child },
  };
});

vi.mock('../src/sync/run.js', () => ({
  default: vi.fn().mockResolvedValue({ counts: { customers: 5 } }),
  carryForwardFailedCounts: vi.fn((prev, curr) => curr),
}));

// Never post to Discord from tests.
vi.mock('../src/util/discord.js', () => ({
  sendDiscord: vi.fn(() => Promise.resolve(false)),
  isDiscordEnabled: vi.fn(() => false),
}));

vi.mock('../src/sync/bankLines.js', () => ({
  pullRecentBankLines: vi.fn().mockResolvedValue({
    ok: true,
    from: '2026-10-12',
    pulledAt: new Date().toISOString(),
    accounts: [{ accountId: 5, fetched: 2, created: 1, updated: 0 }],
  }),
}));

// The Staffology sync itself is mocked: the pull endpoint only starts it and waits.
vi.mock('../src/staffology/controller.js', async (importOriginal) => ({
  ...(await importOriginal()),
  triggerStaffologySync: vi.fn(async () => ({
    started: true,
    reason: null,
    promise: Promise.resolve({ employees: { listed: 3, upserted: 3 }, payRuns: { listed: 2, fetched: 1, skippedClosed: 1 }, entries: { upserted: 3 }, errors: [] }),
  })),
}));

vi.mock('../src/sync/pull.js', () => ({
  pullSingleEntity: vi.fn().mockResolvedValue({
    ok: true,
    action: 'updated',
    entityType: 'invoice',
    entityId: 'INV-1',
    Id: 123,
    detailSyncedAt: new Date().toISOString(),
  }),
  debugEntity: vi.fn().mockResolvedValue({
    entityType: 'invoice',
    entityId: 'INV-1',
    mongo: null,
    kashflow: null,
    diagnosis: ['NOT_IN_MONGO: Document not found in MongoDB.'],
  }),
  ENTITY_CONFIG: {
    purchase: { lookupField: 'Number' },
    invoice:  { lookupField: 'Number' },
    quote:    { lookupField: 'Number' },
    customer: { lookupField: 'Code' },
    supplier: { lookupField: 'Code' },
    project:  { lookupField: 'Number' },
  },
}));

vi.mock('../src/db/mongoose.js', () => ({
  isMongooseEnabled: vi.fn(() => false),
  connectMongoose: vi.fn(),
  getMongoDb: vi.fn(),
}));


vi.mock('../src/db/dedup.js', () => ({
  runDedup: vi.fn(),
}));

vi.mock('../src/server/cron.js', () => ({
  startCron: vi.fn(),
  stopCron:  vi.fn(),
  getCronHealth: vi.fn(() => ({ status: 'disabled' })),
  getCronState:  vi.fn(),
  publicCronHealth: vi.fn((h) => h),
}));

vi.mock('../src/server/settingsStore.js', () => ({
  default: {
    getSettings:        vi.fn().mockResolvedValue(null),
    upsertCronSettings: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('../src/server/runStore.js', () => ({
  default: {
    beginRun:     vi.fn().mockResolvedValue('test-run-id'),
    recordChange: vi.fn().mockResolvedValue('change-id'),
    recordLog:    vi.fn().mockResolvedValue('log-id'),
    finishRun:    vi.fn().mockResolvedValue(true),
    markInterruptedRuns: vi.fn().mockResolvedValue(0),
    listRuns:     vi.fn().mockResolvedValue([]),
    getRun:       vi.fn().mockResolvedValue(null),
    revertChange: vi.fn().mockResolvedValue({ ok: true }),
    requestPull:  vi.fn((type, id) => ({
      ok: true,
      plan: {
        action: 'pull',
        entityType: type,
        entityId: id,
        note: 'Manual single-entity pull requested (no execution yet)',
      },
    })),
  },
}));

// ---------------------------------------------------------------------------
// App import (triggers app.listen on PORT=0)
// ---------------------------------------------------------------------------

let app;
let server;
let summariseRunChanges;
let formatRunChange;

beforeAll(async () => {
  const mod = await import('../src/server/index.js');
  app = mod.app;
  server = mod.server;
  summariseRunChanges = mod.summariseRunChanges;
  formatRunChange = mod.formatRunChange;
  // Give the listen callback a tick to settle
  await new Promise((r) => setTimeout(r, 50));
});

afterAll(() => {
  // Close the server that was opened at import time
  if (server && typeof server.close === 'function') {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// Auth & CSRF helpers
// ---------------------------------------------------------------------------

const JWT_SECRET = 'test-server-jwt-secret';

function makeSsoToken(payload = {}) {
  return jwt.sign(
    { sub: 'test-user', email: 'test@example.com', role: 'admin', ...payload },
    JWT_SECRET,
    { audience: 'hcs-sync', issuer: 'hcs-app', expiresIn: '1h' }
  );
}

const csrfLib = new CsrfTokens();

function makeCsrf() {
  const secret = csrfLib.secretSync();
  const token  = csrfLib.create(secret);
  return { secret, token };
}

/** Return a cookie string with SSO + CSRF cookies. */
function authCookies(csrf) {
  const sso = makeSsoToken();
  return [`hcs_sso=${sso}`, `hcs_sync_csrf_secret=${csrf.secret}`].join('; ');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Express server routes', () => {

  // ── Public endpoints (no auth required) ────────────────────────────────

  describe('GET /health', () => {
    it('returns 200 with status JSON', async () => {
      const res = await supertest(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body).toHaveProperty('isRunning');
      expect(res.body).toHaveProperty('cron');
    });
  });

  describe('GET /cron/health', () => {
    it('returns 200 when cron is disabled', async () => {
      const res = await supertest(app).get('/cron/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('disabled');
    });
  });

  // ── Auth redirect behaviour ────────────────────────────────────────────

  describe('SSO auth guard', () => {
    it('redirects unauthenticated requests to /login', async () => {
      const res = await supertest(app).get('/');
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^\/login/);
    });

    it('allows access with a valid SSO cookie', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/status')
        .set('Cookie', `hcs_sso=${sso}`);
      expect(res.status).toBe(200);
    });

    // A JSON endpoint must not be answered with a redirect to the login *page*:
    // fetch() follows redirects by default, so the caller receives a 200 full of
    // HTML that it cannot distinguish from a real response. The dashboard poller
    // did exactly that and re-requested /login once a second indefinitely.
    it('answers an unauthenticated /status with 401 JSON, not a redirect', async () => {
      const res = await supertest(app).get('/status');
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ ok: false });
      expect(res.body.login).toMatch(/^\/login/);
    });

    it('answers an unauthenticated /logs.json with 401 JSON', async () => {
      const res = await supertest(app).get('/logs.json');
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ ok: false });
    });

    it('answers an unauthenticated /dedup/status with 401 JSON', async () => {
      const res = await supertest(app).get('/dedup/status');
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ ok: false });
    });

    it('answers 401 when the caller asks for JSON outright', async () => {
      const res = await supertest(app).get('/history').set('Accept', 'application/json');
      expect(res.status).toBe(401);
    });

    it('answers 401 for an XMLHttpRequest', async () => {
      const res = await supertest(app).get('/history').set('X-Requested-With', 'XMLHttpRequest');
      expect(res.status).toBe(401);
    });

    // Browsers send Accept: text/html,...,*/* when navigating. Those must keep
    // redirecting, or an expired session lands the user on raw JSON.
    it('still redirects a browser navigation to /login', async () => {
      const res = await supertest(app)
        .get('/history')
        .set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^\/login/);
    });
  });

  // Default login: hand off to hcs-app's GET /sso/hcs-sync, which signs the
  // user in (or reuses their session) and sends them back with the cookie.
  describe('GET /login (redirect mode, the default)', () => {
    const returnTo = (location) => new URL(location).searchParams.get('return_to');

    it('redirects to the hcs-app handoff with a return_to back to /login', async () => {
      const res = await supertest(app).get('/login?next=/history').set('Host', 'sync.example.co.uk');
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/^https:\/\/app\.example.co.uk\/sso\/hcs-sync\?return_to=/);
      const back = new URL(returnTo(res.headers.location));
      expect(back.host).toBe('sync.example.co.uk');
      expect(back.pathname).toBe('/login');
      expect(back.searchParams.get('next')).toBe('/history');
      expect(back.searchParams.get('sso_return')).toBe('1');
    });

    it('says sign-in is not set up when no hcs-app address is configured', async () => {
      const saved = process.env.HCS_APP_BASE_URL;
      delete process.env.HCS_APP_BASE_URL;
      try {
        const res = await supertest(app).get('/login?next=/history');
        expect(res.status).toBe(503);
        expect(res.headers.location).toBeUndefined();
        expect(res.text).toContain('Sign-in is not set up');
      } finally {
        process.env.HCS_APP_BASE_URL = saved;
      }
    });

    it('does not carry an off-site next through the handoff', async () => {
      const res = await supertest(app).get('/login?next=//evil.example/x');
      const back = new URL(returnTo(res.headers.location));
      expect(back.searchParams.get('next')).toBe('/');
    });

    it('uses HCS_SYNC_PUBLIC_URL for the return address when set', async () => {
      process.env.HCS_SYNC_PUBLIC_URL = 'https://sync.example.test/';
      try {
        const res = await supertest(app).get('/login');
        expect(returnTo(res.headers.location)).toMatch(/^https:\/\/sync\.example\.test\/login\?/);
      } finally {
        delete process.env.HCS_SYNC_PUBLIC_URL;
      }
    });

    // Back from hcs-app with no cookie we can verify (wrong cookie domain or a
    // different HCS_SSO_JWT_SECRET). Redirecting again would loop between the
    // two apps forever, so this must stop and say so.
    it('shows an error instead of looping when the handoff returns without a cookie', async () => {
      const res = await supertest(app).get('/login?next=/&sso_return=1');
      expect(res.status).toBe(500);
      expect(res.headers.location).toBeUndefined();
      expect(res.text).toContain('Sign-in did not complete');
      expect(res.text).not.toContain('status-badge');
    });

    it('lets the handoff return through to next when the cookie is valid', async () => {
      const res = await supertest(app)
        .get('/login?next=/history&sso_return=1')
        .set('Cookie', `hcs_sso=${makeSsoToken()}`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/history');
    });

    it('does not accept a password POST', async () => {
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/login')
        .set('Cookie', `hcs_sync_csrf_secret=${csrf.secret}`)
        .set('x-csrf-token', csrf.token)
        .type('form')
        .send({ username: 'someone', password: 'pw', next: '/history' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/login?next=%2Fhistory');
      expect(res.headers['set-cookie'] || []).not.toEqual(expect.arrayContaining([expect.stringMatching(/^hcs_sso=[^;]+/)]));
    });
  });

  describe('GET /logout', () => {
    const cookies = (res) => res.headers['set-cookie'] || [];

    it('clears the host-only cookie and the shared-domain one hcs-app set', async () => {
      const res = await supertest(app)
        .get('/logout')
        .set('Host', 'sync.example.co.uk')
        .set('Cookie', `hcs_sso=${makeSsoToken()}`);
      expect(res.status).toBe(200);
      const cleared = cookies(res).filter((c) => c.startsWith('hcs_sso=;'));
      expect(cleared).toHaveLength(2);
      expect(cleared.some((c) => /Domain=\.example.co.uk/i.test(c))).toBe(true);
      expect(cleared.some((c) => !/Domain=/i.test(c))).toBe(true);
    });

    it('uses HCS_SSO_COOKIE_DOMAIN when set', async () => {
      process.env.HCS_SSO_COOKIE_DOMAIN = '.example.test';
      try {
        const res = await supertest(app).get('/logout');
        expect(cookies(res).some((c) => /Domain=\.example\.test/i.test(c))).toBe(true);
      } finally {
        delete process.env.HCS_SSO_COOKIE_DOMAIN;
      }
    });

    // Redirecting to /login would go straight back through hcs-app and, with
    // its session still open, sign the user in again.
    it('shows a signed-out page rather than redirecting, even without a cookie', async () => {
      const res = await supertest(app).get('/logout');
      expect(res.status).toBe(200);
      expect(res.headers.location).toBeUndefined();
      expect(res.text).toContain('Signed out');
      expect(res.text).toContain('https://app.example.co.uk/user/logout');
    });
  });

  describe('GET /login (form mode)', () => {
    beforeAll(() => { process.env.HCS_SYNC_LOGIN_MODE = 'form'; });
    afterAll(() => { delete process.env.HCS_SYNC_LOGIN_MODE; });

    it('renders the login page when unauthenticated', async () => {
      const res = await supertest(app).get('/login');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Log in');
      expect(res.text).toContain('action="/login"');
    });

    it('redirects to next when already authenticated', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/login?next=/')
        .set('Cookie', `hcs_sso=${sso}`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/');
    });

    // A passkey only works on hcs-app's address, so the form offers the
    // hcs-app handoff for it — but only when there is an hcs-app to reach.
    it('offers "Sign in with a passkey" through the hcs-app handoff', async () => {
      const saved = process.env.HCS_SYNC_API_KEY;
      process.env.HCS_SYNC_API_KEY = 'test-key';
      try {
        const res = await supertest(app).get('/login?next=/history');
        expect(res.status).toBe(200);
        expect(res.text).toContain('Sign in with a passkey');
        const href = res.text.match(/href="([^"]*\/sso\/hcs-sync[^"]*)"/);
        expect(href).not.toBeNull();
        const returnTo = new URL(href[1].replace(/&amp;/g, '&')).searchParams.get('return_to');
        expect(returnTo).toContain('/login?next=%2Fhistory');
        expect(returnTo).toContain('sso_return=1');
      } finally {
        if (saved === undefined) delete process.env.HCS_SYNC_API_KEY; else process.env.HCS_SYNC_API_KEY = saved;
      }
    });

    it('leaves the passkey link out without an hcs-app (local dev bypass)', async () => {
      const saved = process.env.HCS_SYNC_API_KEY;
      delete process.env.HCS_SYNC_API_KEY;
      try {
        const res = await supertest(app).get('/login');
        expect(res.text).not.toContain('Sign in with a passkey');
      } finally {
        if (saved !== undefined) process.env.HCS_SYNC_API_KEY = saved;
      }
    });

    // layout.ejs loads /static/app.js on every page, so the dashboard poller
    // runs on the login page too. There, /status answering 401 is the normal
    // resting state rather than an expired session, and the poller's 401
    // branch reloads — which re-runs app.js and reloads again, a loop no one
    // can type through. app.js therefore only starts polling when #status-badge
    // is present. That gate is only correct while the login page has no such
    // element; this pins it.
    it('does not carry the dashboard poller sentinel', async () => {
      const res = await supertest(app).get('/login');
      expect(res.status).toBe(200);
      expect(res.text).toContain('/static/app.js');
      expect(res.text).not.toContain('status-badge');
    });
  });

  // ── Authenticated JSON endpoints ───────────────────────────────────────

  describe('GET /status', () => {
    it('returns progress state JSON', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/status')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('isRunning');
    });
  });

  describe('GET /logs.json', () => {
    it('returns logs array', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/logs.json')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('logs');
      expect(Array.isArray(res.body.logs)).toBe(true);
    });
  });

  // ── Authenticated HTML pages ───────────────────────────────────────────

  describe('GET / (dashboard)', () => {
    it('renders the dashboard page', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('Dashboard');
    });

    // The other half of the app.js poller gate: it starts only when
    // #status-badge is on the page, so the dashboard must keep carrying it or
    // the status panel silently stops updating with nothing logged anywhere.
    it('carries the poller sentinel the dashboard updates', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.text).toContain('status-badge');
    });
  });

  describe('GET /history', () => {
    it('renders the history page', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/history')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('History');
    });

    it('returns 403 for authenticated non-admin users', async () => {
      const sso = makeSsoToken({ role: 'viewer' });
      const res = await supertest(app)
        .get('/history')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(403);
      expect(res.text).toContain('admin access required');
    });
  });

  describe('GET /logs', () => {
    it('renders the logs page', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/logs')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('Log');
    });
  });

  describe('GET /settings', () => {
    it('renders the settings page', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/settings')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('Settings');
    });
  });

  // ── CSRF protection ────────────────────────────────────────────────────

  describe('CSRF enforcement', () => {
    it('blocks POST without CSRF token', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .post('/pull')
        .set('Cookie', `hcs_sso=${sso}`)
        .send({ entityType: 'customers', entityId: 'C001' });

      expect(res.status).toBe(403);
    });

    it('allows POST with valid CSRF token', async () => {
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/pull')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token)
        .send({ entityType: 'customers', entityId: 'C001' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    // The secret cookie is minted by any request that arrives without one, and a
    // browser fetches `<link rel="manifest">` without credentials. When /static
    // sat behind this middleware, loading /login minted secret A into the form and
    // the manifest fetch that followed minted secret B over the top, so the POST
    // that came next failed with "Invalid CSRF token" — nobody could log in.
    // Static assets must never mint a secret; only pages that can carry a token.
    it('does not mint a CSRF secret for uncredentialed static asset requests', async () => {
      for (const asset of ['/static/manifest.json', '/static/app.js']) {
        const res = await supertest(app).get(asset);
        expect(res.status).toBe(200);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    });

    it('builds the manifest with the company name and the hcs-app icons', async () => {
      const saved = process.env.COMPANY_NAME;
      process.env.COMPANY_NAME = 'Example Building Co LTD';
      try {
        const res = await supertest(app).get('/static/manifest.json');
        const body = JSON.parse(res.text);
        expect(body.name).toBe('Example Building Co LTD | Sync');
        expect(body.icons.map((i) => i.src)).toEqual([
          'https://app.example.co.uk/brand/icon-192.png',
          'https://app.example.co.uk/brand/icon-512.png',
        ]);
      } finally {
        if (saved === undefined) delete process.env.COMPANY_NAME; else process.env.COMPANY_NAME = saved;
      }
    });

    it('lets pages load images from hcs-app and nowhere else off-site', async () => {
      const res = await supertest(app).get('/health');
      const img = /img-src ([^;]*)/.exec(res.headers['content-security-policy'])[1];
      expect(img.split(' ').sort()).toEqual(["'self'", 'data:', 'https://app.example.co.uk'].sort());
    });

  });

  // ── Run change summary ─────────────────────────────────────────────────

  // Modelled on run 40d1f72a (05/08/2026 13:00). That run reported "Changes: 1"
  // and a Discord alert naming only `purchases`, because the reporting list was
  // hardcoded to 8 resources and keyed on count deltas alone — so 17 new bank
  // transactions and 8,690 modified ones were both invisible.
  describe('summariseRunChanges', () => {
    const prev = { purchases: 14356, bankTransactions: 13849, suppliers: 950, journals: 400 };
    const curr = {
      purchases: 14359, bankTransactions: 13866, suppliers: 950, journals: 400,
      bankTransactionsSoftDeleted: 2, quotesSoftDeleted: 1,
    };
    const mongo = {
      purchases: { upserted: 3, modified: 14 },
      bankTransactions: { upserted: 17, modified: 8690 },
      suppliers: { upserted: 0, modified: 5 },
      journals: { upserted: 0, modified: 0 },
    };

    it('reports collections outside the old hardcoded list', () => {
      const names = summariseRunChanges(prev, curr, mongo).map((c) => c.name);
      expect(names).toContain('bankTransactions');
      expect(names).toContain('purchases');
    });

    it('reports in-place modifications when the count did not change', () => {
      const suppliers = summariseRunChanges(prev, curr, mongo).find((c) => c.name === 'suppliers');
      expect(suppliers).toBeDefined();
      expect(suppliers.countChanged).toBe(false);
      expect(suppliers.modified).toBe(5);
      expect(formatRunChange(suppliers)).toContain('5 modified');
    });

    it('omits collections that neither changed count nor were modified', () => {
      const names = summariseRunChanges(prev, curr, mongo).map((c) => c.name);
      expect(names).not.toContain('journals');
    });

    it('omits the soft-delete tallies, which are not collections', () => {
      const names = summariseRunChanges(prev, curr, mongo).map((c) => c.name);
      expect(names).not.toContain('bankTransactionsSoftDeleted');
      expect(names).not.toContain('quotesSoftDeleted');
    });

    it('orders by write volume so the Discord field cap keeps the biggest', () => {
      expect(summariseRunChanges(prev, curr, mongo)[0].name).toBe('bankTransactions');
    });

    it('formats a count delta alongside the modified tally', () => {
      const bt = summariseRunChanges(prev, curr, mongo).find((c) => c.name === 'bankTransactions');
      expect(formatRunChange(bt)).toBe('13849 → 13866 (+17) · 8690 modified');
    });

    it('stays silent on a genuine no-op run', () => {
      expect(summariseRunChanges(prev, prev, { purchases: { upserted: 0, modified: 0 } })).toEqual([]);
    });

    // `bankTransactionsFetched` is the per-run fetch tally kept alongside the
    // stored count. It is a diagnostic, not a collection, and it swings by a
    // whole account whenever one fails — exactly the phantom delta that made
    // 2026-08-16 01:08 read as "-8433". It must never reach the alert.
    it('omits the fetch tally, which is not a collection', () => {
      const names = summariseRunChanges(
        { ...prev, bankTransactionsFetched: 13955 },
        { ...curr, bankTransactionsFetched: 5522 },
        mongo,
      ).map((c) => c.name);
      expect(names).not.toContain('bankTransactionsFetched');
    });

    // The whole point of counting stored rows instead of fetched ones: when an
    // account times out, the collection is untouched, so there is no delta to
    // report and the only thing worth saying is that an account was skipped.
    it('reports no bankTransactions count delta when an account was skipped', () => {
      const skipped = summariseRunChanges(
        { bankTransactions: 13955, bankTransactionsFetched: 13955 },
        { bankTransactions: 13955, bankTransactionsFetched: 5522 },
        null,
      );
      expect(skipped).toEqual([]);
    });
  });

  // ── POST /run ──────────────────────────────────────────────────────────

  describe('POST /run', () => {
    it('starts a sync and redirects to dashboard', async () => {
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/run')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token);

      // Should redirect to / after starting
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/');
    });
  });

  // ── POST /pull ─────────────────────────────────────────────────────────

  describe('POST /pull', () => {
    it('returns pull result JSON', async () => {
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/pull')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token)
        .send({ entityType: 'invoice', entityId: 'INV-1' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.entityType).toBe('invoice');
    });
  });

  // ── POST /api/pull (machine-to-machine) ────────────────────────────────

  describe('POST /api/pull', () => {
    it('rejects requests without an API key (401)', async () => {
      const res = await supertest(app)
        .post('/api/pull')
        .send({ entityType: 'invoice', entityId: 'INV-1' });

      expect(res.status).toBe(401);
      expect(res.body.ok).toBe(false);
    });

    it('rejects requests with a wrong API key (401)', async () => {
      const res = await supertest(app)
        .post('/api/pull')
        .set('X-Sync-Api-Key', 'not-the-key')
        .send({ entityType: 'invoice', entityId: 'INV-1' });

      expect(res.status).toBe(401);
    });

    it('returns pull result with a valid API key — no cookie or CSRF needed', async () => {
      const res = await supertest(app)
        .post('/api/pull')
        .set('X-Sync-Api-Key', 'test-sync-api-key')
        .send({ entityType: 'invoice', entityId: 'INV-1' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.entityType).toBe('invoice');
    });

    it('returns 400 when entityType or entityId is missing', async () => {
      const res = await supertest(app)
        .post('/api/pull')
        .set('X-Sync-Api-Key', 'test-sync-api-key')
        .send({ entityType: 'invoice' });

      expect(res.status).toBe(400);
    });
  });

  // ── POST /api/bank/pull (hcs-app's "Pull live") ────────────────────────

  describe('POST /api/bank/pull', () => {
    it('rejects requests without an API key (401) and pulls nothing', async () => {
      const { pullRecentBankLines } = await import('../src/sync/bankLines.js');
      pullRecentBankLines.mockClear();
      const res = await supertest(app).post('/api/bank/pull').send({});
      expect(res.status).toBe(401);
      expect(pullRecentBankLines).not.toHaveBeenCalled();
    });

    it('pulls with a valid API key, no cookie or CSRF needed', async () => {
      const { pullRecentBankLines } = await import('../src/sync/bankLines.js');
      pullRecentBankLines.mockClear();
      const res = await supertest(app)
        .post('/api/bank/pull')
        .set('X-Sync-Api-Key', 'test-sync-api-key')
        .send({ accountId: 5 });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.accounts[0].accountId).toBe(5);
      expect(pullRecentBankLines).toHaveBeenCalledWith({ accountId: 5, days: undefined });
    });

    it('returns 400 for an account id that is not a number', async () => {
      const { pullRecentBankLines } = await import('../src/sync/bankLines.js');
      pullRecentBankLines.mockClear();
      const res = await supertest(app)
        .post('/api/bank/pull')
        .set('X-Sync-Api-Key', 'test-sync-api-key')
        .send({ accountId: 'abc' });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('accountId must be a number');
      expect(pullRecentBankLines).not.toHaveBeenCalled();
    });

    // The handler on its own, so a sync in progress and overlapping pulls can be staged.
    describe('handler', () => {
      const fakeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (b) => { res.body = b; return res; };
        return res;
      };
      const load = async () => (await import('../src/server/routes/bankPull.js')).makeBankPullHandler;

      it('refuses while a sync run is in progress (409) and pulls nothing', async () => {
        const pull = vi.fn();
        const handler = (await load())({ isSyncRunning: () => true, pull, log: () => {} });
        const res = fakeRes();
        await handler({ body: {} }, res);
        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({ ok: false, busy: true, message: 'A sync run is in progress' });
        expect(pull).not.toHaveBeenCalled();
      });

      it('refuses a second pull while one is in progress, then allows the next', async () => {
        let finish;
        const pull = vi.fn(() => new Promise((resolve) => { finish = () => resolve({ ok: true, accounts: [] }); }));
        const handler = (await load())({ isSyncRunning: () => false, pull, log: () => {} });
        const first = fakeRes();
        const running = handler({ body: {} }, first);
        const second = fakeRes();
        await handler({ body: {} }, second);
        expect(second.statusCode).toBe(409);
        expect(second.body).toEqual({ ok: false, busy: true, message: 'A bank pull is already in progress' });
        finish();
        await running;
        expect(first.statusCode).toBe(200);
        pull.mockResolvedValueOnce({ ok: true, accounts: [] });
        const third = fakeRes();
        await handler({ body: {} }, third);
        expect(third.statusCode).toBe(200);
        expect(pull).toHaveBeenCalledTimes(2);
      });

      it('answers 500 with the reason when the pull throws, and is free again afterwards', async () => {
        const pull = vi.fn().mockRejectedValueOnce(new Error('MongoDB is not configured')).mockResolvedValueOnce({ ok: true, accounts: [] });
        const logged = [];
        const handler = (await load())({ isSyncRunning: () => false, pull, log: (e) => logged.push(e) });
        const res = fakeRes();
        await handler({ body: { days: 30 } }, res);
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ ok: false, message: 'MongoDB is not configured' });
        expect(pull).toHaveBeenCalledWith({ accountId: null, days: 30 });
        expect(logged.some((e) => e.level === 'error')).toBe(true);
        const next = fakeRes();
        await handler({ body: {} }, next);
        expect(next.statusCode).toBe(200);
      });
    });
  });

  // ── POST /api/staffology/pull (hcs-app's "Pull from Staffology") ───────

  describe('POST /api/staffology/pull', () => {
    it('rejects requests without an API key (401) and starts nothing', async () => {
      const { triggerStaffologySync } = await import('../src/staffology/controller.js');
      triggerStaffologySync.mockClear();
      const res = await supertest(app).post('/api/staffology/pull').send({});
      expect(res.status).toBe(401);
      expect(triggerStaffologySync).not.toHaveBeenCalled();
    });

    it('runs the Staffology sync with a valid API key, no cookie or CSRF needed, and answers with its counts', async () => {
      const { triggerStaffologySync } = await import('../src/staffology/controller.js');
      triggerStaffologySync.mockClear();
      const res = await supertest(app).post('/api/staffology/pull').set('X-Sync-Api-Key', 'test-sync-api-key').send({});
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.payRuns).toEqual({ listed: 2, fetched: 1, skippedClosed: 1 });
      expect(res.body.errors).toEqual([]);
      expect(typeof res.body.pulledAt).toBe('string');
      expect(triggerStaffologySync).toHaveBeenCalledWith({ requestedBy: 'hcs-app' });
    });

    describe('handler', () => {
      const fakeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (b) => { res.body = b; return res; };
        return res;
      };
      const load = async () => (await import('../src/server/routes/staffologyPull.js')).makeStaffologyPullHandler;
      const run = async (trigger) => {
        const res = fakeRes();
        await (await load())({ trigger, log: () => {} })({ body: {} }, res);
        return res;
      };

      it('answers 409 busy while a Staffology sync is already running', async () => {
        const res = await run(async () => ({ started: false, reason: 'already-running' }));
        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({ ok: false, busy: true, message: 'A Staffology sync is already running' });
      });

      it('answers 409 when Staffology is not configured', async () => {
        const res = await run(async () => ({ started: false, reason: 'not-configured' }));
        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({ ok: false, notConfigured: true, message: 'Staffology is not configured' });
      });

      it('answers 500, not 503, when the Staffology settings could not be read (503 means the key is not set up)', async () => {
        const res = await run(async () => ({ started: false, reason: 'settings-unavailable', promise: Promise.resolve(null) }));
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ ok: false, message: 'The Staffology settings could not be read' });
      });

      it('answers 500 when the sync itself fails', async () => {
        const res = await run(async () => ({ started: true, promise: Promise.resolve(null) }));
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ ok: false, message: 'Staffology sync failed' });
      });

      it('answers 500 with the reason when starting the sync throws', async () => {
        const res = await run(async () => { throw new Error('MongoDB is not configured'); });
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ ok: false, message: 'MongoDB is not configured' });
      });

      it('waits for the sync to finish before answering', async () => {
        let finish;
        const promise = new Promise((resolve) => { finish = () => resolve({ employees: {}, payRuns: {}, entries: {}, errors: [] }); });
        const res = fakeRes();
        const pending = (await load())({ trigger: async () => ({ started: true, promise }), log: () => {} })({ body: {} }, res);
        await new Promise((r) => setTimeout(r, 10));
        expect(res.body).toBeNull();
        finish();
        await pending;
        expect(res.statusCode).toBe(200);
        expect(res.body.ok).toBe(true);
      });

      it('reports steps that failed as messages only, with ok false', async () => {
        const res = await run(async () => ({ started: true, promise: Promise.resolve({ employees: {}, payRuns: {}, entries: {}, errors: [{ step: 'payruns', message: 'Request failed with status code 500', detail: { name: 'x' } }] }) }));
        expect(res.statusCode).toBe(200);
        expect(res.body.ok).toBe(false);
        expect(res.body.errors).toEqual(['Request failed with status code 500']);
      });
    });
  });

  // ── GET /history/:id ───────────────────────────────────────────────────

  describe('GET /history/:id', () => {
    it('returns 404 when run is not found', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/history/nonexistent-id')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(404);
    });
  });

  // ── POST /dedup ────────────────────────────────────────────────────────

  describe('POST /dedup', () => {
    it('returns 400 when MongoDB is not configured', async () => {
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/dedup')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token);

      expect(res.status).toBe(400);
      expect(res.text).toMatch(/MongoDB is not configured/);
    });
  });

  // ── GET /dedup/status ──────────────────────────────────────────────────

  describe('GET /dedup/status', () => {
    it('returns dedup status JSON', async () => {
      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/dedup/status')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('running');
      expect(res.body).toHaveProperty('lastResult');
    });
  });

  // ── POST /settings/cron ────────────────────────────────────────────────

  describe('POST /settings/cron', () => {
    it('redirects with error when Mongoose is disabled', async () => {
      // isMongooseEnabled is already mocked to return false
      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/settings/cron')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token)
        .send({ enabled: '1', schedule: '0 * * * *' });

      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('error=');
      expect(res.headers.location).toContain('MongoDB');
    });
  });

  // ── POST /history/:id/revert/:changeId ─────────────────────────────────

  describe('POST /history/:id/revert/:changeId', () => {
    it('redirects to run history on successful revert', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      runStoreMock.revertChange.mockResolvedValueOnce({ ok: true });

      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/history/run-1/revert/change-1')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token)
        .send({ note: 'reverting' });

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/history/run-1');
    });

    it('returns 400 when revert fails', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      runStoreMock.revertChange.mockResolvedValueOnce({ ok: false, message: 'Cannot revert' });

      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/history/run-1/revert/change-bad')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token);

      expect(res.status).toBe(400);
    });
  });

  // ── GET /history/:id (existing run) ────────────────────────────────────

  describe('GET /history/:id (existing run)', () => {
    it('renders run details when run exists', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      runStoreMock.getRun.mockResolvedValueOnce({
        id: 'run-123',
        status: 'completed',
        startedAt: new Date().toISOString(),
        changes: [],
        logs: [],
        summary: {},
      });

      const sso = makeSsoToken();
      const res = await supertest(app)
        .get('/history/run-123')
        .set('Cookie', `hcs_sso=${sso}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('Run on ');
    });
  });

  describe('GET /history/:id (run with warnings)', () => {
    it('shows failed lists, lagging collections and the freshness table', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      const stale = { kind: 'quote', collection: 'quotes', highestStored: 41200, nextAvailable: 51764, gap: 10563, stale: true };
      runStoreMock.getRun.mockResolvedValueOnce({
        id: 'run-warn',
        status: 'finished',
        startedAt: Date.now(),
        changes: [],
        logs: [],
        summary: {
          counts: {},
          failedFetches: ['journals', 'vatReturns'],
          freshness: {
            threshold: 5,
            checks: [stale, { kind: 'project', collection: 'projects', highestStored: 41301, nextAvailable: 41302, gap: 0, stale: false }],
            stale: [stale],
            unreadable: [{ kind: 'purchase', collection: 'purchases', message: 'next purchase down' }],
          },
          warnings: {
            bankAccountsNotFetched: [],
            failedFetches: ['journals', 'vatReturns'],
            stale: [stale],
            freshnessUnreadable: [{ kind: 'purchase', collection: 'purchases', message: 'next purchase down' }],
          },
        },
      });

      const res = await supertest(app)
        .get('/history/run-warn')
        .set('Cookie', `hcs_sso=${makeSsoToken()}`);

      expect(res.status).toBe(200);
      expect(res.text).toContain('Completed with warnings');
      expect(res.text).toContain('journals, vatReturns');
      expect(res.text).toContain('KashFlow next is 51764 (10563 behind)');
      expect(res.text).toContain('next purchase down');
      expect(res.text).toContain('Freshness');
    });

    it('shows no warnings block for a clean run', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      runStoreMock.getRun.mockResolvedValueOnce({
        id: 'run-clean', status: 'finished', startedAt: Date.now(), changes: [], logs: [],
        summary: { counts: {}, failedFetches: [], freshness: null, warnings: null },
      });
      const res = await supertest(app)
        .get('/history/run-clean')
        .set('Cookie', `hcs_sso=${makeSsoToken()}`);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('Completed with warnings');
    });
  });

  describe('triggerSync() run summary', () => {
    it('stores failed lists and freshness warnings in the run summary and logs a warning', async () => {
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      const runMock = (await import('../src/sync/run.js')).default;
      const { triggerSync } = await import('../src/server/syncController.js');
      const stale = { kind: 'quote', collection: 'quotes', highestStored: 1, nextAvailable: 100, gap: 98, stale: true };
      runMock.mockResolvedValueOnce({
        counts: { customers: 5 },
        failedFetches: ['products'],
        partial: { bankTransactions: [] },
        freshness: { threshold: 5, checks: [stale], stale: [stale], unreadable: [] },
      });
      runStoreMock.finishRun.mockClear();
      runStoreMock.recordLog.mockClear();

      const { promise } = await triggerSync({ requestedBy: 'test' });
      await promise;

      const summary = runStoreMock.finishRun.mock.calls.at(-1)[1];
      expect(summary.failedFetches).toEqual(['products']);
      expect(summary.freshness.stale).toEqual([stale]);
      expect(summary.warnings).toMatchObject({ failedFetches: ['products'], stale: [stale] });
      expect(runStoreMock.recordLog).toHaveBeenCalledWith('test-run-id', expect.objectContaining({
        level: 'warn',
        message: 'Sync completed with warnings',
        meta: expect.objectContaining({ failedFetches: ['products'], staleCollections: ['quotes'] }),
      }));
    });
  });

  // ── GET /history/:id collection drilldown and audit filter ─────────────

  describe('GET /history/:id collection names', () => {
    // The run page links drilldowns by run-summary key ('vatRates') and audit
    // filters by Mongo collection name ('vatrates'). Both must resolve to the
    // real collection; a single hand-kept allowlist conflated the two.
    async function fetchRunPage(query) {
      const { isMongooseEnabled, getMongoDb } = await import('../src/db/mongoose.js');
      const runStoreMock = (await import('../src/server/runStore.js')).default;
      const queried = [];
      const fakeCursor = (docs) => ({
        sort: () => fakeCursor(docs),
        limit: () => fakeCursor(docs),
        toArray: async () => docs,
      });
      isMongooseEnabled.mockReturnValue(true);
      getMongoDb.mockResolvedValue({
        collection: (name) => ({
          find: (filter) => {
            queried.push({ name, filter });
            return fakeCursor(name === 'audit_log' ? [] : [{ VATId: 1 }]);
          },
        }),
      });
      runStoreMock.getRun.mockResolvedValueOnce({
        id: 'run-9', status: 'finished', startedAt: new Date().toISOString(), changes: [], logs: [],
        summary: {
          mongo: { vatRates: { upserted: 1 } },
          mongoUpserts: { vatRates: { filters: [{ VATId: 1 }] } },
        },
      });
      try {
        const res = await supertest(app)
          .get(`/history/run-9?${query}`)
          .set('Cookie', `hcs_sso=${makeSsoToken()}`);
        return { res, queried };
      } finally {
        isMongooseEnabled.mockReturnValue(false);
      }
    }

    it('drills into a camelCase summary key via its real collection', async () => {
      const { res, queried } = await fetchRunPage('mongoCollection=vatRates&mongoType=upserted');
      expect(res.status).toBe(200);
      const docsQuery = queried.find((q) => q.name !== 'audit_log');
      expect(docsQuery).toEqual({ name: 'vatrates', filter: { $or: [{ VATId: 1 }] } });
    });

    it('accepts collections beyond the original eight', async () => {
      const { queried } = await fetchRunPage('mongoCollection=bankTransactions&mongoType=upserted');
      expect(queried.map((q) => q.name)).toContain('banktransactions');
    });

    it('filters the audit trail by Mongo collection name', async () => {
      const { queried } = await fetchRunPage('auditCollection=vatrates');
      expect(queried.find((q) => q.name === 'audit_log').filter).toEqual({ runId: 'run-9', collection: 'vatrates' });
    });

    it('rejects names that are not synced collections', async () => {
      const { queried } = await fetchRunPage('mongoCollection=users&mongoType=upserted&auditCollection=users');
      // No document query at all, and the audit filter falls back to "all".
      expect(queried.map((q) => q.name)).toEqual(['audit_log']);
      expect(queried[0].filter).toEqual({ runId: 'run-9' });
    });
  });

  // ── POST /dedup success (Mongo enabled) ────────────────────────────────

  describe('POST /dedup success', () => {
    it('runs dedup and redirects when Mongo is enabled', async () => {
      const { isMongooseEnabled, getMongoDb } = await import('../src/db/mongoose.js');
      const { runDedup } = await import('../src/db/dedup.js');

      isMongooseEnabled.mockReturnValue(true);
      getMongoDb.mockResolvedValue({});
      runDedup.mockResolvedValue({ actions: [], duplicatesFound: 0 });

      const csrf = makeCsrf();
      const res = await supertest(app)
        .post('/dedup')
        .set('Cookie', authCookies(csrf))
        .set('x-csrf-token', csrf.token);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/?dedup=done');

      // Reset mocks
      isMongooseEnabled.mockReturnValue(false);
    });
  });

  // ── Expired JWT ────────────────────────────────────────────────────────

  describe('expired/tampered JWT', () => {
    it('redirects when SSO token is expired', async () => {
      const expired = jwt.sign(
        { sub: 'test-user' },
        JWT_SECRET,
        { audience: 'hcs-sync', issuer: 'hcs-app', expiresIn: '-1s' }
      );
      const res = await supertest(app)
        .get('/')
        .set('Cookie', `hcs_sso=${expired}`);

      expect(res.status).toBe(302);
    });

    it('redirects when SSO token is signed with wrong secret', async () => {
      const bad = jwt.sign(
        { sub: 'test-user' },
        'wrong-secret',
        { audience: 'hcs-sync', issuer: 'hcs-app', expiresIn: '1h' }
      );
      const res = await supertest(app)
        .get('/')
        .set('Cookie', `hcs_sso=${bad}`);

      expect(res.status).toBe(302);
    });
  });
});
