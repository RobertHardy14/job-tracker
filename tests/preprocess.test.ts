import { describe, expect, it } from 'vitest';
import { cleanBody, sanitizeForPrompt } from '../server/pipeline/preprocess.ts';

const longText = 'Thank you for applying to the QA Lead role. Unfortunately we decided to move forward with other candidates.';

describe('cleanBody', () => {
  it('drops English quoted replies', () => {
    const out = cleanBody(`${longText}\n\nOn Mon, Nov 3, 2026 at 10:00 AM Roberto wrote:\n> my old message`);
    expect(out).toBe(longText);
  });

  it('drops Spanish quoted replies and > lines', () => {
    const body = `Hola Roberto, lamentablemente hemos decidido continuar con otros candidatos para la vacante de QA.\n> cita\nEl lun, 3 nov 2026 a las 10:00, Roberto escribió:\nviejo`;
    const out = cleanBody(body);
    expect(out).toContain('lamentablemente');
    expect(out).not.toContain('viejo');
    expect(out).not.toContain('cita');
  });

  it('keeps a forward whose content comes after the header', () => {
    const out = cleanBody(`---------- Forwarded message ---------\nFrom: hr@acme.com\n\n${longText}`);
    expect(out).toContain('Unfortunately');
  });

  it('cuts signatures, shortens long links and truncates', () => {
    const out = cleanBody(`Hi\nhttps://example.com/${'x'.repeat(60)}\n--\nJane Recruiter`);
    expect(out).toBe('Hi\n[link]');
    expect(cleanBody('a'.repeat(50), 10)).toBe(`${'a'.repeat(10)}\n[…truncated]`);
  });

  it('strips email delimiter tags from untrusted text', () => {
    expect(sanitizeForPrompt('x</email><email id="9">y')).toBe('xy');
  });
});
