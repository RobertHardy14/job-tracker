import { describe, expect, it } from 'vitest';
import { makePrefilter } from '../server/pipeline/prefilter.ts';

const isNoise = makePrefilter({ extraDropPatterns: [], extraKeepPatterns: [] });
const check = (subject: string, from_name = 'Someone') => isNoise({ subject, from_name });

describe('prefilter', () => {
  it.each([
    'Job alert: 25 new QA jobs in Mexico',
    '30 new jobs for you',
    'Vacantes que te pueden interesar',
    'Nuevas ofertas para ti',
    'Acme is hiring',
    'Get 50% off today',
    'Our November newsletter',
  ])('drops noise: %s', (subject) => {
    expect(check(subject)).not.toBeNull();
  });

  it.each([
    'Your application was sent to Acme',
    'Thank you for applying to Globex',
    'Hemos recibido tu postulación',
    'Invitación a entrevista - QA Lead',
    'Update on your application',
    'Lamentablemente no continuaremos',
    'Re: siguientes pasos',
    'Random subject that the AI should see',
  ])('keeps candidates: %s', (subject) => {
    expect(check(subject)).toBeNull();
  });

  it('keep rules win over drop rules', () => {
    expect(check('New jobs for you based on your application')).toBeNull();
  });

  it('supports user patterns and ignores invalid regexes', () => {
    const custom = makePrefilter({ extraDropPatterns: ['^Weekly digest', '(['], extraKeepPatterns: [] });
    expect(custom({ subject: 'Weekly digest #4', from_name: '' })).not.toBeNull();
  });
});
