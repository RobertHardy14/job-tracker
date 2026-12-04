import { describe, expect, it } from 'vitest';
import { applyUpdate, mergeApplications, nextStatus, normalizeCompany, roleSimilarity } from '../server/pipeline/matching.ts';
import { senderDomain } from '../server/pipeline/domains.ts';
import { memRepo, msg } from './helpers.ts';

describe('normalizeCompany', () => {
  it.each([
    ['Banco Azteca, S.A. de C.V.', 'banco azteca'],
    ['Acme Inc.', 'acme'],
    ['Telefónica España S.L.', 'telefonica espana'],
    ['Procter & Gamble', 'procter and gamble'],
    ['Co', 'co'],
  ])('%s -> %s', (input, expected) => expect(normalizeCompany(input)).toBe(expected));
});

describe('senderDomain', () => {
  it('reduces to the registrable domain', () => {
    expect(senderDomain('jobs@mail.acme.com')).toBe('acme.com');
    expect(senderDomain('rh@talento.bancoazteca.com.mx')).toBe('bancoazteca.com.mx');
    expect(senderDomain('bad')).toBe('');
  });
});

describe('roleSimilarity', () => {
  it('matches the same role across wording', () => {
    expect(roleSimilarity('Senior QA Lead', 'QA Lead (Remote)')).toBeGreaterThanOrEqual(0.3);
    expect(roleSimilarity('Data Engineer', 'QA Lead')).toBe(0);
  });
});

describe('nextStatus', () => {
  const app = (status: any, last = '2026-11-05') => ({ status, last_update_at: last, status_locked: 0 });
  it('moves forward with newer emails', () => {
    expect(nextStatus(app('applied'), 'interview', '2026-11-06')).toBe('interview');
    expect(nextStatus(app('interview'), 'rejected', '2026-11-06')).toBe('rejected');
  });
  it('ignores an older acknowledgement after a rejection', () => {
    expect(nextStatus(app('rejected'), 'acknowledged', '2026-11-01')).toBe('rejected');
  });
  it('does not regress on a newer low-rank email', () => {
    expect(nextStatus(app('interview'), 'acknowledged', '2026-11-06')).toBe('interview');
  });
  it('a rejection is permanent; offer and withdrawn reopen only for real re-engagement', () => {
    expect(nextStatus(app('rejected'), 'acknowledged', '2026-11-06')).toBe('rejected');
    expect(nextStatus(app('rejected'), 'interview', '2026-11-06')).toBe('rejected');
    expect(nextStatus(app('withdrawn'), 'acknowledged', '2026-11-06')).toBe('withdrawn');
    expect(nextStatus(app('withdrawn'), 'interview', '2026-11-06')).toBe('interview');
  });
  it('any update clears no_response, and a lock pins the status', () => {
    expect(nextStatus(app('no_response'), 'rejected', '2026-11-01')).toBe('rejected');
    expect(nextStatus({ ...app('applied'), status_locked: 1 }, 'offer', '2026-11-06')).toBe('applied');
  });
});

describe('applyUpdate', () => {
  it('creates, then updates the same application by company + role and by conversation', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ conversationId: 'conv-a', receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const first = applyUpdate(repo, { email: e1, company: 'Acme Inc.', role: 'QA Lead', location: 'Remote', status: 'acknowledged', summary: 'Received' });
    expect(first.created).toBe(true);

    const e2 = repo.upsertEmail(msg({ conversationId: 'conv-b', receivedAt: '2026-11-03T10:00:00.000Z' })).row;
    const second = applyUpdate(repo, { email: e2, company: 'ACME', role: 'Senior QA Lead', location: null, status: 'interview', summary: 'Interview' });
    expect(second).toEqual({ applicationId: first.applicationId, created: false });

    repo.setEmailStage(e2.id, 'done', { applicationId: second.applicationId });
    const e3 = repo.upsertEmail(msg({ conversationId: 'conv-b', receivedAt: '2026-11-05T10:00:00.000Z' })).row;
    const third = applyUpdate(repo, { email: e3, company: 'Totally Different Name', role: null, location: null, status: 'rejected', summary: 'No' });
    expect(third.applicationId).toBe(first.applicationId);

    const app = repo.getApplication(first.applicationId)!;
    expect(app.status).toBe('rejected');
    expect(app.location).toBe('Remote');
    expect(app.applied_at).toBe('2026-11-01T10:00:00.000Z');
    expect(repo.eventsForApplication(app.id)).toHaveLength(3);
  });

  it('keeps a clearly different role at the same company separate', () => {
    const repo = memRepo();
    const a = applyUpdate(repo, { email: repo.upsertEmail(msg()).row, company: 'Acme', role: 'QA Lead', location: null, status: 'applied', summary: '' });
    const b = applyUpdate(repo, { email: repo.upsertEmail(msg()).row, company: 'Acme', role: 'Data Engineer', location: null, status: 'applied', summary: '' });
    expect(b.applicationId).not.toBe(a.applicationId);
  });

  it('matches by company sender domain but never by ATS domains', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ fromAddr: 'rh@globex.com' })).row;
    const a = applyUpdate(repo, { email: e1, company: 'Globex', role: null, location: null, status: 'applied', summary: '' });
    repo.setEmailStage(e1.id, 'done', { applicationId: a.applicationId });
    const e2 = repo.upsertEmail(msg({ fromAddr: 'talent@globex.com' })).row;
    expect(applyUpdate(repo, { email: e2, company: 'Globex Corporation Intl', role: null, location: null, status: 'interview', summary: '' }).applicationId).toBe(a.applicationId);
  });
});

describe('agency mediation', () => {
  it('creates the application with both client and agency when the first email names them', () => {
    const repo = memRepo();
    const e = repo.upsertEmail(msg()).row;
    const r = applyUpdate(repo, { email: e, company: 'Realtor.com', agency: 'Tavant', role: 'QA', location: null, status: 'applied', summary: '' });
    expect(repo.getApplication(r.applicationId)).toMatchObject({ company: 'Realtor.com', agency: 'Tavant' });
  });

  it('drops an agency that is just the company itself', () => {
    const repo = memRepo();
    const e = repo.upsertEmail(msg()).row;
    const r = applyUpdate(repo, { email: e, company: 'Tavant', agency: 'Tavant Inc.', role: null, location: null, status: 'applied', summary: '' });
    expect(repo.getApplication(r.applicationId)!.agency).toBeNull();
  });

  it('bridges a client email to the application created under the agency name, and promotes the company', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const first = applyUpdate(repo, { email: e1, company: 'Tavant', role: 'QA Engineer', location: null, status: 'applied', summary: 'Agency first' });
    expect(repo.getApplication(first.applicationId)).toMatchObject({ company: 'Tavant', agency: null });

    // The client is revealed: company extraction changes, but the agency bridges it to the same application.
    const e2 = repo.upsertEmail(msg({ conversationId: 'other-thread', receivedAt: '2026-11-03T10:00:00.000Z' })).row;
    const second = applyUpdate(repo, { email: e2, company: 'Realtor.com', agency: 'Tavant', role: 'QA Engineer', location: null, status: 'interview', summary: 'Client revealed' });
    expect(second).toMatchObject({ applicationId: first.applicationId, created: false });

    const app = repo.getApplication(first.applicationId)!;
    expect(app).toMatchObject({ company: 'Realtor.com', company_key: 'realtorcom', agency: 'Tavant' });
  });

  it('reverse-bridges later agency emails to the already promoted application', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const first = applyUpdate(repo, { email: e1, company: 'Realtor.com', agency: 'Tavant', role: 'QA', location: null, status: 'applied', summary: '' });
    // A follow-up where the extraction only sees the agency (client unnamed in this email).
    const e2 = repo.upsertEmail(msg({ conversationId: 'new-thread', receivedAt: '2026-11-02T10:00:00.000Z' })).row;
    const second = applyUpdate(repo, { email: e2, company: 'Tavant', role: 'QA', location: null, status: 'interview', summary: '' });
    expect(second.applicationId).toBe(first.applicationId);
    // ...and the promotion does not regress the company back to the agency.
    expect(repo.getApplication(first.applicationId)).toMatchObject({ company: 'Realtor.com', agency: 'Tavant' });
  });

  it('does not match across clients of the same agency (agency-to-agency is too weak)', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    applyUpdate(repo, { email: e1, company: 'Cedars Bank', agency: 'Tavant', role: 'QA', location: null, status: 'applied', summary: '' });
    const e2 = repo.upsertEmail(msg({ conversationId: 'unrelated', receivedAt: '2026-11-02T10:00:00.000Z' })).row;
    const second = applyUpdate(repo, { email: e2, company: 'Realtor.com', agency: 'Tavant', role: 'QA', location: null, status: 'applied', summary: '' });
    expect(second.created).toBe(true);
    expect(repo.listApplications()).toHaveLength(2);
  });

  it('does not promote when the user edited the agency to something else', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const first = applyUpdate(repo, { email: e1, company: 'Tavant', role: null, location: null, status: 'applied', summary: '' });
    repo.updateApplication(first.applicationId, { agency: 'User-corrected agency' });
    const e2 = repo.upsertEmail(msg({ conversationId: 'other', receivedAt: '2026-11-02T10:00:00.000Z' })).row;
    applyUpdate(repo, { email: e2, company: 'Realtor.com', agency: 'Tavant', role: null, location: null, status: 'interview', summary: '' });
    const app = repo.getApplication(first.applicationId)!;
    expect(app).toMatchObject({ company: 'Tavant', agency: 'User-corrected agency' });
  });

  it('fills a missing agency on an application already named after the client', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const first = applyUpdate(repo, { email: e1, company: 'Realtor.com', role: null, location: null, status: 'applied', summary: '' });
    const e2 = repo.upsertEmail(msg({ conversationId: 'other', receivedAt: '2026-11-02T10:00:00.000Z' })).row;
    applyUpdate(repo, { email: e2, company: 'Realtor.com', agency: 'Tavant', role: null, location: null, status: 'acknowledged', summary: '' });
    expect(repo.getApplication(first.applicationId)!.agency).toBe('Tavant');
  });

  it('merging keeps the agency and dedupes contacts', () => {
    const repo = memRepo();
    const e1 = repo.upsertEmail(msg({ fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma', receivedAt: '2026-11-01T10:00:00.000Z' })).row;
    const a = applyUpdate(repo, { email: e1, company: 'Tavant', role: 'QA', location: null, status: 'applied', summary: '' });
    const e2 = repo.upsertEmail(msg({ fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma', conversationId: 'other', receivedAt: '2026-11-02T10:00:00.000Z' })).row;
    const b = applyUpdate(repo, { email: e2, company: 'Realtor.com', agency: 'Tavant', role: 'QA', location: null, status: 'interview', summary: '', forceNew: true });
    expect(b.applicationId).not.toBe(a.applicationId);

    const merged = mergeApplications(repo, a.applicationId, b.applicationId);
    expect(merged.agency).toBe('Tavant');
    const contacts = repo.contactsForApplication(merged.id);
    expect(contacts.filter((c) => c.email === 'priya@tavant.com')).toHaveLength(1);
  });
});
