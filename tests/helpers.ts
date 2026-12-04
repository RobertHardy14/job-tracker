import { Repo } from '../server/db.ts';
import type { MailSource } from '../server/mail/graph.ts';
import type { Folder, MailMessage } from '../server/types.ts';

export const memRepo = () => new Repo(':memory:');

let seq = 0;
export function msg(over: Partial<MailMessage> = {}): MailMessage {
  seq++;
  return {
    graphId: `g${seq}`,
    internetMessageId: `<m${seq}@test>`,
    conversationId: `c${seq}`,
    folder: 'inbox',
    fromName: 'Talent Team',
    fromAddr: 'no-reply@greenhouse.io',
    subject: `Subject ${seq}`,
    receivedAt: new Date(Date.UTC(2026, 10, 1, 10, seq)).toISOString(),
    preview: 'preview',
    bodyText: 'body',
    ...over,
  };
}

/** In-memory mailbox; records the `since` values it was asked for. */
export class FakeMail implements MailSource {
  readonly calls: { folder: Folder; since: string }[] = [];
  constructor(
    public boxes: Record<Folder, MailMessage[]>,
    private readonly failFolders: Folder[] = [],
  ) {}

  async *listMessages(folder: Folder, since: string): AsyncIterable<MailMessage> {
    this.calls.push({ folder, since });
    if (this.failFolders.includes(folder)) throw new Error('boom');
    for (const m of this.boxes[folder].filter((x) => x.receivedAt >= since)) yield { ...m, folder };
  }
}

/** Pulls `<email id="N"` ids out of a prompt. */
export const idsIn = (prompt: string) => [...prompt.matchAll(/<email id="(\d+)"/g)].map((m) => m[1]);
