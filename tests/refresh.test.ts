import { describe, expect, it } from 'vitest';
import { MockProvider } from '../server/llm/mock.ts';
import { LlmError } from '../server/llm/provider.ts';
import { RefreshService } from '../server/pipeline/refresh.ts';
import { FakeMail, idsIn, memRepo, msg } from './helpers.ts';

const NOW = new Date('2026-11-12T12:00:00.000Z');

/** AI double: screens by subject keyword, extracts by a per-subject table. */
function fakeAi(repo: ReturnType<typeof memRepo>, table: Record<string, object>) {
  return new MockProvider((prompt, schema: any) => {
    const ids = idsIn(prompt);
    const isScreen = schema.properties.results.items.required.includes('relevant');
    return {
      results: ids.map((id) => {
        const subject = repo.getEmail(Number(id))!.subject;
        if (isScreen) return { id, relevant: !/spam/i.test(subject), reason: 'test' };
        return {
          id,
          category: 'application_update',
          company: null,
          role: null,
          location: null,
          status: null,
          confidence: 0.9,
          summary: subject,
          ...table[subject],
        };
      }),
    };
  });
}

describe('RefreshService', () => {
  it('scans Inbox and Junk, filters noise, and tracks applications incl. ones misfiled in Junk', async () => {
    const repo = memRepo();
    const rejection = msg({ subject: 'Update on your application', receivedAt: '2026-11-10T09:00:00.000Z' });
    const mail = new FakeMail({
      inbox: [
        msg({ subject: 'Thank you for applying', receivedAt: '2026-11-01T09:00:00.000Z' }),
        msg({ subject: '25 new jobs for you' }),
        msg({ subject: 'Lunch?' }),
      ],
      junk: [rejection, msg({ subject: 'You won spam prize' })],
    });
    const ai = fakeAi(repo, {
      'Thank you for applying': { company: 'Acme', role: 'QA Lead', status: 'acknowledged' },
      'Update on your application': { company: 'Acme', role: 'QA Lead', status: 'rejected' },
      'Lunch?': { category: 'not_job_related' },
    });
    const svc = new RefreshService(repo, () => mail, ai, () => NOW);
    await svc.run();

    const p = svc.status();
    expect(p.errors).toEqual([]);
    expect(p.fetched).toEqual({ inbox: 3, junk: 2 });
    expect(p).toMatchObject({ newEmails: 5, prefiltered: 1, screenedOut: 1, created: 1, updated: 1, ignored: 1 });
    expect(ai.calls).toHaveLength(2); // one screening batch + one extraction batch

    const [app] = repo.listApplications();
    expect(app).toMatchObject({ company: 'Acme', status: 'rejected' });
    const linked = repo.emailsForApplication(app.id);
    expect(linked.map((e) => e.folder).sort()).toEqual(['inbox', 'junk']);

    // First run looks back 30 days; the watermark then moves to the time of this fetch.
    expect(mail.calls[0].since).toBe('2026-10-13T12:00:00.000Z');
    expect(repo.getSettings().watermarks).toEqual({ inbox: NOW.toISOString(), junk: NOW.toISOString() });
    expect(repo.lastRun()?.status).toBe('success');
  });

  it('dedupes a message moved from Junk to Inbox and only processes new mail next time', async () => {
    const repo = memRepo();
    const m = msg({ subject: 'Interview invitation', receivedAt: '2026-11-12T11:30:00.000Z' });
    const mail = new FakeMail({ inbox: [], junk: [m] });
    const ai = fakeAi(repo, { 'Interview invitation': { company: 'Globex', status: 'interview' } });
    const svc = new RefreshService(repo, () => mail, ai, () => NOW);
    await svc.run();
    expect(ai.calls).toHaveLength(2);

    mail.boxes = { inbox: [{ ...m, graphId: 'moved' }], junk: [] };
    await svc.run();
    expect(svc.status().fetched.inbox).toBe(1); // still inside the 1h overlap window
    expect(svc.status().newEmails).toBe(0);
    expect(ai.calls).toHaveLength(2); // nothing new to analyze
    expect(repo.listApplications()).toHaveLength(1);
    expect(repo.listEmails(['done'])[0].folder).toBe('inbox');
    expect(mail.calls.at(-1)!.since).toBe('2026-11-12T11:00:00.000Z'); // watermark minus 1h overlap
  });

  it('stores the interview date-time on the event and exposes it on the application', async () => {
    const repo = memRepo();
    const mail = new FakeMail({ inbox: [msg({ subject: 'Interview invite', receivedAt: '2026-11-11T00:00:00.000Z' })], junk: [] });
    const ai = fakeAi(repo, {
      'Interview invite': { company: 'Globex', status: 'interview', interview_at: '2026-11-20T15:00' },
    });
    await new RefreshService(repo, () => mail, ai, () => NOW).run();
    const [app] = repo.listApplications();
    expect(app.interview_at).toBe('2026-11-20T15:00');
    expect(repo.eventsForApplication(app.id)[0]).toMatchObject({ status: 'interview', scheduled_at: '2026-11-20T15:00' });
  });

  it('sends low-confidence or incomplete results to Review', async () => {
    const repo = memRepo();
    const mail = new FakeMail({ inbox: [msg({ subject: 'Next steps' }), msg({ subject: 'Your candidacy' })], junk: [] });
    const ai = fakeAi(repo, {
      'Next steps': { company: 'Acme', status: 'interview', confidence: 0.3 },
      'Your candidacy': { status: 'rejected' },
    });
    const svc = new RefreshService(repo, () => mail, ai, () => NOW);
    await svc.run();
    expect(svc.status().review).toBe(2);
    expect(repo.listEmails(['review']).map((e) => e.stage_reason).sort()).toEqual(['company unknown', 'low confidence (0.30)']);
  });

  it('keeps emails queued when Codex hits a usage limit, and still advances the mail watermark', async () => {
    const repo = memRepo();
    const mail = new FakeMail({ inbox: [msg({ subject: 'Application received', receivedAt: '2026-11-11T00:00:00.000Z' })], junk: [] });
    const ai = new MockProvider(() => {
      throw new LlmError('Codex: usage limit reached', true);
    });
    const svc = new RefreshService(repo, () => mail, ai, () => NOW);
    await svc.run();
    expect(svc.status().errors[0]).toMatch(/usage limit/);
    expect(repo.lastRun()?.status).toBe('partial');
    expect(repo.emailsByStage(['new'])).toHaveLength(1);
    expect(repo.getSettings().watermarks.inbox).toBe(NOW.toISOString());
  });

  it('continues with Inbox when Junk fails, and fails the run when both fail', async () => {
    const repo = memRepo();
    const ai = fakeAi(repo, {});
    const half = new RefreshService(repo, () => new FakeMail({ inbox: [], junk: [] }, ['junk']), ai, () => NOW);
    await half.run();
    expect(half.status().errors).toEqual(['Junk: boom']);
    expect(repo.getSettings().watermarks.junk).toBeUndefined();

    const none = new RefreshService(repo, () => new FakeMail({ inbox: [], junk: [] }, ['inbox', 'junk']), ai, () => NOW);
    await none.run();
    expect(repo.lastRun()?.status).toBe('failed');
  });

  it('flags old unanswered applications as no_response', async () => {
    const repo = memRepo();
    const mail = new FakeMail({ inbox: [msg({ subject: 'Application sent', receivedAt: '2026-10-01T00:00:00.000Z' })], junk: [] });
    const ai = fakeAi(repo, { 'Application sent': { company: 'Initech', status: 'applied' } });
    repo.updateSettings({ lookbackDays: 60 });
    await new RefreshService(repo, () => mail, ai, () => NOW).run();
    expect(repo.listApplications()[0].status).toBe('no_response');
  });

  it('records a timeline event when marking no_response, flagging the application as updated', async () => {
    const repo = memRepo();
    const app = repo.createApplication({
      company: 'Initech',
      company_key: 'initech',
      role: null,
      location: null,
      status: 'applied',
      applied_at: '2026-09-01T00:00:00.000Z',
      last_update_at: '2026-09-01T00:00:00.000Z',
      created_from: 'email',
    });
    repo.markSeen(app.id, '2020-01-01T00:00:00.000Z');
    const svc = new RefreshService(repo, () => new FakeMail({ inbox: [], junk: [] }), fakeAi(repo, {}), () => NOW);
    await svc.run();

    const [row] = repo.listApplications();
    expect(row).toMatchObject({ status: 'no_response', unseen: 'updated' });
    expect(row.unseen_summary).toBe('No response after 15 days without an update');
    expect(repo.eventsForApplication(app.id)[0]).toMatchObject({ status: 'no_response', email_id: null });

    // The status is already no_response, so a second run doesn't record it again.
    await svc.run();
    expect(repo.eventsForApplication(app.id)).toHaveLength(1);
  });

  it('end to end: agency mediation links client emails, promotes the company and records contacts', async () => {
    const repo = memRepo();
    const mail = new FakeMail({
      inbox: [
        msg({ subject: 'Opportunity for QA Engineer', fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma', receivedAt: '2026-11-09T09:00:00.000Z' }),
        msg({ subject: 'Interview with Realtor.com', fromAddr: 'no-reply@greenhouse.io', receivedAt: '2026-11-11T09:00:00.000Z' }),
      ],
      junk: [],
    });
    const ai = fakeAi(repo, {
      'Opportunity for QA Engineer': { company: 'Tavant', role: 'QA Engineer', status: 'applied', signer_name: 'Priya Sharma', signer_title: 'Technical Recruiter' },
      'Interview with Realtor.com': { company: 'Realtor.com', agency: 'Tavant', role: 'QA Engineer', status: 'interview' },
    });
    await new RefreshService(repo, () => mail, ai, () => NOW).run();

    const apps = repo.listApplications();
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ company: 'Realtor.com', agency: 'Tavant', status: 'interview' });
    expect(repo.emailsForApplication(apps[0].id)).toHaveLength(2);
    const contacts = repo.contactsForApplication(apps[0].id);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ name: 'Priya Sharma', email: 'priya@tavant.com', role: 'Technical Recruiter' });
  });

  it('flags in-process applications as no_response only after the longer threshold', async () => {
    const repo = memRepo();
    const mk = (status: string, lastUpdate: string) =>
      repo.createApplication({
        company: `Co-${status}-${lastUpdate}`,
        company_key: `co${status}${lastUpdate}`.replace(/[^a-z0-9]/g, ''),
        role: null,
        location: null,
        status: status as any,
        applied_at: '2026-09-01T00:00:00.000Z',
        last_update_at: lastUpdate,
        created_from: 'email',
      });
    // NOW is 2026-11-12: 20 days is past the early threshold (15d) but inside the in-process one (30d).
    const interview20d = mk('interview', '2026-10-23T00:00:00.000Z');
    const interview35d = mk('interview', '2026-10-08T00:00:00.000Z');
    const applied20d = mk('applied', '2026-10-23T00:00:00.000Z');

    const svc = new RefreshService(repo, () => new FakeMail({ inbox: [], junk: [] }), fakeAi(repo, {}), () => NOW);
    await svc.run();

    expect(repo.getApplication(interview20d.id)!.status).toBe('interview');
    expect(repo.getApplication(interview35d.id)!.status).toBe('no_response');
    expect(repo.getApplication(applied20d.id)!.status).toBe('no_response');
  });

  it('a scheduled interview keeps the process alive: silence counts from the interview, not the scheduling email', () => {
    const repo = memRepo();
    const mk = (scheduledAt: string) => {
      const app = repo.createApplication({
        company: `Co-${scheduledAt}`,
        company_key: `co${scheduledAt}`.replace(/[^a-z0-9]/g, ''),
        role: null,
        location: null,
        status: 'interview',
        applied_at: '2026-09-01T00:00:00.000Z',
        last_update_at: '2026-10-01T00:00:00.000Z', // scheduling email 42 days ago
        created_from: 'email',
      });
      repo.addEvent({
        application_id: app.id,
        email_id: null,
        status: 'interview',
        date: '2026-10-01T00:00:00.000Z',
        summary: 'Interview scheduled',
        scheduled_at: scheduledAt,
      });
      return app;
    };
    const future = mk('2026-11-20T15:00'); // interview hasn't happened yet
    const recent = mk('2026-11-07T15:00'); // interview was 5 days ago — too soon to be ghosted
    const ancient = mk('2026-10-05T15:00'); // interview was 38 days ago — ghosted

    const svc = new RefreshService(repo, () => new FakeMail({ inbox: [], junk: [] }), fakeAi(repo, {}), () => NOW);
    return svc.run().then(() => {
      expect(repo.getApplication(future.id)!.status).toBe('interview');
      expect(repo.getApplication(recent.id)!.status).toBe('interview');
      expect(repo.getApplication(ancient.id)!.status).toBe('no_response');
    });
  });

  it('re-evaluation rebuilds the timeline without flagging identical events as new', async () => {
    const repo = memRepo();
    const mail = new FakeMail({ inbox: [msg({ subject: 'Interview invitation', receivedAt: '2026-11-11T00:00:00.000Z' })], junk: [] });
    const ai = fakeAi(repo, { 'Interview invitation': { company: 'Globex', status: 'interview' } });
    const svc = new RefreshService(repo, () => mail, ai, () => NOW);
    await svc.run();
    const id = repo.listApplications()[0].id;

    // Pretend the event arrived long ago and the user has seen everything since then.
    repo.db.exec("UPDATE events SET created_at = '2020-01-01T00:00:00.000Z'");
    repo.markSeen(id, '2026-01-01T00:00:00.000Z');
    expect(repo.listApplications()[0].unseen).toBeNull();

    await svc.runReevaluate(id);
    const [row] = repo.listApplications();
    expect(row.unseen).toBeNull();
    expect(repo.eventsForApplication(id)[0].created_at).toBe('2020-01-01T00:00:00.000Z');
  });
});
