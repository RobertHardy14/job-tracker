/** Lines that start a quoted reply / forwarded history (EN + ES). Everything from here on is dropped. */
const QUOTE_START = [
  /^On .{0,200}wrote:\s*$/i,
  /^El .{0,200}escribi[oó]:\s*$/i,
  /^-{2,}\s*Original Message\s*-{2,}/i,
  /^-{2,}\s*Mensaje original\s*-{2,}/i,
  /^-{2,}\s*Forwarded message\s*-{2,}/i,
  /^-{2,}\s*Mensaje reenviado\s*-{2,}/i,
  /^_{10,}\s*$/,
  /^(From|De):\s.+\n(Sent|Enviado|Date|Fecha)( el)?:\s/im,
];

const SIGNATURE_START = /^(--|—)\s*$/;

export function cleanBody(text: string, maxChars = 4000): string {
  let body = text.replace(/\r\n?/g, '\n');

  for (const re of QUOTE_START) {
    const m = re.flags.includes('m') ? body.match(re) : matchLine(body, re);
    // Only cut when real content precedes the quote; otherwise (e.g. a forward) keep the history.
    if (m?.index !== undefined && body.slice(0, m.index).trim().length >= 80) body = body.slice(0, m.index);
  }

  const lines: string[] = [];
  for (const line of body.split('\n')) {
    if (SIGNATURE_START.test(line.trim())) break;
    if (line.trimStart().startsWith('>')) continue;
    lines.push(line);
  }

  body = lines
    .join('\n')
    .replace(/<?https?:\/\/\S{40,}>?/g, '[link]')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();

  return body.length > maxChars ? `${body.slice(0, maxChars)}\n[…truncated]` : body;
}

function matchLine(body: string, re: RegExp): { index: number } | null {
  let offset = 0;
  for (const line of body.split('\n')) {
    if (re.test(line.trim())) return { index: offset };
    offset += line.length + 1;
  }
  return null;
}

/** Normalises text for untrusted-data embedding in prompts: strips our delimiter tags. */
export function sanitizeForPrompt(text: string): string {
  return text.replace(/<\/?\s*email[^>]*>/gi, '');
}
