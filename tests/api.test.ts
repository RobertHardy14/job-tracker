import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/app.ts';
import { MockProvider } from '../server/llm/mock.ts';
import { RefreshService } from '../server/pipeline/refresh.ts';
import { FakeMail, idsIn, memRepo, msg } from './helpers.ts';

function setup(extractOverride: object = {}, gate?: Promise<void>) {
  const repo = memRepo();
  const ai = new MockProvider(async (prompt, schema: any) => (await gate, {
    results: idsIn(prompt).map((id) =>
      schema.properties.results.items.required.includes('relevant')
        ? { id, relevant: true, reason: '' }
        : { id, category: 'application_update', company: 'Acme', role: 'QA', location: null, status: 'applied', confidence: 0.9, summary: 's', ...extractOverride },
    ),
  }));
  const mail = new FakeMail({ inbox: [msg({ subject: 'Application sent', receivedAt: '2026-11-11T00:00:00.000Z' })], junk: [] });
  const refresh = new RefreshService(repo, () => mail, ai, () => new Date('2026-11-12T00:00:00.000Z'));
  const app = createApp({
    repo,
    refresh,
    auth: { status: async () => ({ configured: true, connected: true, account: 'me@hotmail.com', pending: false, error: null }), connect() {}, async disconnect() {} },
    codexStatus: async () => ({ found: true, path: 'codex', loggedIn: true, detail: '' }),
    llmStatus: async () => ({ provider: 'codex', ready: true, detail: '' }),
    allowedHosts: ['127.0.0.1'],
  });
  return { repo, refresh, app, ai };
}

const local = (app: any) => ({
  get: (u: string) => request(app).get(u).set('Host', '127.0.0.1'),
  post: (u: string) => request(app).post(u).set('Host', '127.0.0.1'),
  patch: (u: string) => request(app).patch(u).set('Host', '127.0.0.1'),
  delete: (u: string) => request(app).delete(u).set('Host', '127.0.0.1'),
});

describe('API', () => {
  it('rejects unexpected Host headers', async () => {
    const { app } = setup();
    await request(app).get('/api/health').set('Host', 'evil.example').expect(403);
  });

  it('refreshes and exposes applications, detail, stats', async () => {
    let open!: () => void;
    const { app, refresh } = setup({}, new Promise<void>((r) => (open = r)));
    const api = local(app);
    await api.post('/api/refresh').expect(202);
    await api.post('/api/refresh').expect(409);
    open();
    while (refresh.isRunning()) await new Promise((r) => setTimeout(r, 5));

    const status = await api.get('/api/refresh/status').expect(200);
    expect(status.body.lastRun.status).toBe('success');

    const list = await api.get('/api/applications').expect(200);
    expect(list.body).toHaveLength(1);
    const detail = await api.get(`/api/applications/${list.body[0].id}`).expect(200);
    expect(detail.body.events).toHaveLength(1);
    expect(detail.body.emails[0]).not.toHaveProperty('body_text');

    const stats = await api.get('/api/stats').expect(200);
    expect(stats.body).toMatchObject({ total: 1, byStatus: { applied: 1 } });
  });

  it('manual create/patch locks status; validation errors are 400', async () => {
    const { app } = setup();
    const api = local(app);
    const created = await api.post('/api/applications').send({ company: 'Initech', status: 'applied' }).expect(201);
    const patched = await api.patch(`/api/applications/${created.body.id}`).send({ status: 'interview' }).expect(200);
    expect(patched.body).toMatchObject({ status: 'interview', status_locked: 1 });
    // A manual status change lands in the timeline but doesn't flag the row as unseen.
    const detail = await api.get(`/api/applications/${created.body.id}`).expect(200);
    expect(detail.body.events[0]).toMatchObject({ status: 'interview', email_id: null, summary: 'Status set manually (applied → interview)' });
    const list = await api.get('/api/applications').expect(200);
    expect(list.body[0].unseen).toBeNull();
    await api.post('/api/applications').send({ company: '', status: 'nope' }).expect(400);
    await api.delete(`/api/applications/${created.body.id}`).expect(204);
    await api.get(`/api/applications/${created.body.id}`).expect(404);
  });

  it('flags new and updated applications until they are opened', async () => {
    const { app, refresh, repo } = setup();
    await refresh.run();
    const api = local(app);

    let [row] = (await api.get('/api/applications').expect(200)).body;
    expect(row.unseen).toBe('new');

    await api.post(`/api/applications/${row.id}/seen`).expect(200);
    [row] = (await api.get('/api/applications').expect(200)).body;
    expect(row.unseen).toBeNull();

    // An event recorded after seen_at flags the row as updated.
    repo.addEvent({
      application_id: row.id,
      email_id: null,
      status: 'interview',
      date: '2026-11-12T01:00:00.000Z',
      summary: 'Interview invite',
    });
    [row] = (await api.get('/api/applications').expect(200)).body;
    expect(row.unseen).toBe('updated');
    expect(row.unseen_summary).toBe('Interview invite');

    await new Promise((r) => setTimeout(r, 10));
    await api.post(`/api/applications/${row.id}/seen`).expect(200);
    [row] = (await api.get('/api/applications').expect(200)).body;
    expect(row.unseen).toBeNull();
  });

  it('review queue: confirm creates an application, dismiss ignores', async () => {
    const { app, refresh, repo } = setup({ company: null });
    await refresh.run();
    const api = local(app);
    const review = await api.get('/api/review').expect(200);
    expect(review.body).toHaveLength(1);
    await api.post(`/api/emails/${review.body[0].id}/confirm`).send({ company: 'Hooli', role: 'QA', status: 'rejected' }).expect(200);
    expect(repo.listApplications()[0]).toMatchObject({ company: 'Hooli', status: 'rejected' });
    expect((await api.get('/api/review')).body).toHaveLength(0);
  });

  it('track re-runs the AI with a hint for an ignored email', async () => {
    const { app, refresh, repo, ai } = setup({ category: 'job_alert' });
    await refresh.run();
    const api = local(app);
    const ignored = await api.get('/api/ignored').expect(200);
    expect(ignored.body[0].stage).toBe('ignored');
    await api.post(`/api/emails/${ignored.body[0].id}/track`).expect(200);
    expect(ai.calls.at(-1)!.prompt).toContain('IS about one of their job applications');
    expect(repo.getSettings()).toBeTruthy();
  });

  it('settings patch is validated', async () => {
    const { app } = setup();
    const api = local(app);
    const res = await api.patch('/api/settings').send({ lookbackDays: 14, extraDropPatterns: ['^Digest'] }).expect(200);
    expect(res.body).toMatchObject({ lookbackDays: 14, extraDropPatterns: ['^Digest'] });
    await api.patch('/api/settings').send({ lookbackDays: -1 }).expect(400);
    const safe = await api.get('/api/safe-senders').expect(200);
    expect(safe.body.some((d: any) => d.domain === 'greenhouse.io')).toBe(true);
  });

  it('safe senders lists company domains and flags domains seen in Junk first', async () => {
    const { app, repo } = setup();
    const e1 = repo.upsertEmail(msg({ fromAddr: 'hr@globex.com', folder: 'inbox' })).row;
    const e2 = repo.upsertEmail(msg({ fromAddr: 'no-reply@greenhouse.io', folder: 'junk' })).row;
    const created = repo.createApplication({ company: 'Globex', company_key: 'globex', role: null, location: null, status: 'applied', applied_at: e1.received_at, last_update_at: e1.received_at, created_from: 'email' });
    repo.setEmailStage(e1.id, 'done', { applicationId: created.id });
    repo.setEmailStage(e2.id, 'done', { applicationId: created.id });
    const safe = (await local(app).get('/api/safe-senders').expect(200)).body;
    expect(safe[0]).toMatchObject({ domain: 'greenhouse.io', seenInJunk: true });
    expect(safe.find((d: any) => d.domain === 'globex.com')).toMatchObject({ source: 'application', seenInJunk: false });
  });
});
