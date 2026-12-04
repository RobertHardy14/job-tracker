/** Applicant-tracking systems and job boards that send mail on behalf of many companies. */
export const ATS_DOMAINS = [
  'greenhouse.io',
  'lever.co',
  'myworkday.com',
  'myworkdayjobs.com',
  'workday.com',
  'ashbyhq.com',
  'smartrecruiters.com',
  'workable.com',
  'teamtailor.com',
  'jobvite.com',
  'icims.com',
  'successfactors.com',
  'successfactors.eu',
  'taleo.net',
  'personio.de',
  'recruitee.com',
  'bamboohr.com',
  'breezy.hr',
  'applytojob.com',
  'jazzhr.com',
  'pinpointhq.com',
  'rippling.com',
  'linkedin.com',
  'indeed.com',
  'infojobs.net',
  'computrabajo.com',
  'occ.com.mx',
  'glassdoor.com',
  'hackerrank.com',
  'codility.com',
  'hirevue.com',
];

const PERSONAL_MAIL = ['gmail.com', 'googlemail.com', 'hotmail.com', 'outlook.com', 'live.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com'];

/** Domains that don't identify a single employer, so they can't be used to match applications. */
export const GENERIC_DOMAINS = new Set([...ATS_DOMAINS, ...PERSONAL_MAIL]);

const MULTI_PART_TLDS = /\.(com|co|org|net|gob|gov|edu|ac)\.[a-z]{2}$/;

export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  return parts.slice(MULTI_PART_TLDS.test(h) ? -3 : -2).join('.');
}

export function senderDomain(addr: string): string {
  const at = addr.lastIndexOf('@');
  return at === -1 ? '' : registrableDomain(addr.slice(at + 1).trim());
}
