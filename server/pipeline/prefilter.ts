import type { EmailRow, Settings } from '../types.ts';

/** Never prefilter these: they look like real application updates (EN + ES). */
export const DEFAULT_KEEP = [
  String.raw`\bapplication\b`,
  String.raw`\bapplied\b`,
  String.raw`\bapplying\b`,
  String.raw`\bcandidacy\b`,
  String.raw`\binterview`,
  String.raw`\bassessment\b`,
  String.raw`coding (challenge|test)`,
  String.raw`\bunfortunately\b`,
  String.raw`next steps`,
  String.raw`job offer`,
  String.raw`postulaci[oó]n`,
  String.raw`\bpostul`,
  String.raw`candidatura`,
  String.raw`\baplicaci[oó]n\b`,
  String.raw`solicitud`,
  String.raw`entrevista`,
  String.raw`lamentablemente`,
  String.raw`siguientes pasos`,
  String.raw`prueba t[eé]cnica`,
  String.raw`evaluaci[oó]n`,
  String.raw`proceso de selecci[oó]n`,
  String.raw`gracias por (tu|su) inter[eé]s`,
];

/** Obvious noise: job-alert digests, newsletters and promos (EN + ES). */
export const DEFAULT_DROP = [
  String.raw`job alert`,
  String.raw`alerta de empleo`,
  String.raw`new jobs? (for you|matching|similar|near you)`,
  String.raw`jobs? you may be interested in`,
  String.raw`recommended jobs`,
  String.raw`\bis hiring\b`,
  String.raw`(empleos|vacantes|ofertas) (que te (pueden|podr[ií]an) interesar|recomendad[ao]s|para ti)`,
  String.raw`nuevas? (vacantes|ofertas)`,
  String.raw`est[aá]n? contratando`,
  String.raw`newsletter`,
  String.raw`webinar`,
  String.raw`\d+\s?% (off|de descuento)`,
  String.raw`\bpromo(ci[oó]n)?\b`,
];

function compile(patterns: string[]): RegExp[] {
  return patterns.flatMap((p) => {
    try {
      return [new RegExp(p, 'i')];
    } catch {
      return [];
    }
  });
}

export function makePrefilter(settings: Pick<Settings, 'extraDropPatterns' | 'extraKeepPatterns'>) {
  const keep = compile([...DEFAULT_KEEP, ...settings.extraKeepPatterns]);
  const drop = compile([...DEFAULT_DROP, ...settings.extraDropPatterns]);
  /** Returns a reason when the email is obvious noise, otherwise null (send it to the AI). */
  return (email: Pick<EmailRow, 'subject' | 'from_name'>): string | null => {
    const subject = email.subject;
    if (keep.some((re) => re.test(subject))) return null;
    const hit = drop.find((re) => re.test(subject) || re.test(email.from_name));
    return hit ? `Matched rule /${hit.source}/` : null;
  };
}
