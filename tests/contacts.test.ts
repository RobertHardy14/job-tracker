import { describe, expect, it } from 'vitest';
import { backfillLinkedContacts, isPersonalSender, normalizePersonName } from '../server/pipeline/contacts.ts';
import { applyUpdate } from '../server/pipeline/matching.ts';
import { memRepo, msg } from './helpers.ts';

describe('isPersonalSender', () => {
  it('accepts people at company domains', () => {
    expect(isPersonalSender('priya.sharma@tavant.com')).toBe(true);
    expect(isPersonalSender('maria@realtor.com')).toBe(true);
  });
  it('rejects automated senders and team aliases', () => {
    expect(isPersonalSender('no-reply@globex.com')).toBe(false);
    expect(isPersonalSender('donotreply@globex.com')).toBe(false);
    expect(isPersonalSender('notifications@globex.com')).toBe(false);
    expect(isPersonalSender('careers@globex.com')).toBe(false);
    expect(isPersonalSender('talent@globex.com')).toBe(false);
  });
  it('rejects ATS platform senders', () => {
    expect(isPersonalSender('anything@greenhouse.io')).toBe(false);
    expect(isPersonalSender('someone@myworkday.com')).toBe(false);
  });
  it('does not false-positive on names that start with an alias prefix', () => {
    expect(isPersonalSender('hrothgar@acme.com')).toBe(true);
    expect(isPersonalSender('rhys@acme.com')).toBe(true);
  });
});

describe('normalizePersonName', () => {
  it('folds case, accents and whitespace', () => {
    expect(normalizePersonName('  María   López ')).toBe('maria lopez');
  });
});

describe('contact materialization', () => {
  const track = (repo: ReturnType<typeof memRepo>, over: Parameters<typeof msg>[0], signer?: { name?: string | null; title?: string | null }) => {
    const e = repo.upsertEmail(msg(over)).row;
    const r = applyUpdate(repo, {
      email: e,
      company: 'Acme',
      role: null,
      location: null,
      status: 'applied',
      summary: '',
      signerName: signer?.name ?? null,
      signerTitle: signer?.title ?? null,
    });
    return { email: e, applicationId: r.applicationId };
  };

  it('records a human sender as a contact, once', () => {
    const repo = memRepo();
    const { applicationId } = track(repo, { fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma' });
    track(repo, { fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma', conversationId: 'other' });
    const contacts = repo.contactsForApplication(applicationId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ name: 'Priya Sharma', email: 'priya@tavant.com', source: 'sender' });
  });

  it('ignores automated ATS senders', () => {
    const repo = memRepo();
    const { applicationId } = track(repo, { fromAddr: 'no-reply@greenhouse.io', fromName: 'Greenhouse' });
    expect(repo.contactsForApplication(applicationId)).toHaveLength(0);
  });

  it('captures the signer even when the sender is automated', () => {
    const repo = memRepo();
    const { applicationId } = track(repo, { fromAddr: 'no-reply@greenhouse.io', fromName: 'Greenhouse' }, { name: 'Maria Lopez', title: 'Senior Recruiter' });
    const contacts = repo.contactsForApplication(applicationId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ name: 'Maria Lopez', role: 'Senior Recruiter', source: 'signature', email: null });
  });

  it('enriches the sender contact with the signer title instead of duplicating', () => {
    const repo = memRepo();
    const { applicationId } = track(repo, { fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma' }, { name: 'Priya Sharma', title: 'Technical Recruiter' });
    const contacts = repo.contactsForApplication(applicationId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ email: 'priya@tavant.com', role: 'Technical Recruiter' });
  });

  it('does not duplicate a signer already known by name', () => {
    const repo = memRepo();
    const { applicationId } = track(repo, { fromAddr: 'no-reply@greenhouse.io', fromName: 'G' }, { name: 'María López', title: 'Recruiter' });
    track(repo, { fromAddr: 'no-reply@greenhouse.io', fromName: 'G', conversationId: 'x' }, { name: 'Maria Lopez', title: 'Recruiter' });
    expect(repo.contactsForApplication(applicationId)).toHaveLength(1);
  });
});

describe('backfillLinkedContacts', () => {
  it('derives contacts from already linked emails, including signers stored in triage', () => {
    const repo = memRepo();
    const e = repo.upsertEmail(msg({ fromAddr: 'priya@tavant.com', fromName: 'Priya Sharma' })).row;
    const r = applyUpdate(repo, { email: e, company: 'Acme', role: null, location: null, status: 'applied', summary: '' });
    // Simulate a pre-contacts database: no contacts recorded for the link, signer info only inside triage_json.
    for (const c of repo.contactsForApplication(r.applicationId)) repo.deleteContact(c.id);
    repo.setEmailStage(e.id, 'done', { applicationId: r.applicationId, triage: { signer_name: 'Priya Sharma', signer_title: 'Recruiter' } });

    backfillLinkedContacts(repo);
    const contacts = repo.contactsForApplication(r.applicationId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ email: 'priya@tavant.com', role: 'Recruiter' });
  });
});

describe('manual contacts protect the application', () => {
  it('deleteEmptyApplications deletes an application that only has automatic data', () => {
    const repo = memRepo();
    const e = repo.upsertEmail(msg()).row;
    const r = applyUpdate(repo, { email: e, company: 'Acme', role: null, location: null, status: 'applied', summary: '' });
    repo.detachEmails([e.id]);
    repo.deleteEmptyApplications([r.applicationId]);
    expect(repo.getApplication(r.applicationId)).toBeUndefined();
  });

  it('...but keeps one that has a manual contact', () => {
    const repo = memRepo();
    const e = repo.upsertEmail(msg()).row;
    const r = applyUpdate(repo, { email: e, company: 'Acme', role: null, location: null, status: 'applied', summary: '' });
    repo.addContact({ application_id: r.applicationId, name: 'Me Myself', source: 'manual' });
    repo.detachEmails([e.id]);
    repo.deleteEmptyApplications([r.applicationId]);
    expect(repo.getApplication(r.applicationId)).toBeDefined();
  });
});
