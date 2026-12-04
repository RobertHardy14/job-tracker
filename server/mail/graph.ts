import type { Folder, MailMessage } from '../types.ts';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const GRAPH_FOLDER: Record<Folder, string> = { inbox: 'inbox', junk: 'junkemail' };
const SELECT = 'id,internetMessageId,conversationId,subject,from,receivedDateTime,bodyPreview,body';

export interface MailSource {
  /** Yields messages received at or after `sinceIso`, oldest first. */
  listMessages(folder: Folder, sinceIso: string): AsyncIterable<MailMessage>;
}

interface GraphMessage {
  id: string;
  internetMessageId?: string;
  conversationId?: string;
  subject?: string;
  from?: { emailAddress?: { name?: string; address?: string } };
  receivedDateTime: string;
  bodyPreview?: string;
  body?: { contentType: string; content: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GraphMailSource implements MailSource {
  constructor(
    private readonly getToken: () => Promise<string>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async get(url: string): Promise<{ value: GraphMessage[]; '@odata.nextLink'?: string }> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${await this.getToken()}`,
          Prefer: 'outlook.body-content-type="text"',
        },
      });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 2 ** attempt * 2;
        await sleep(Math.min(retryAfter, 60) * 1000);
        continue;
      }
      const detail = await res.text().catch(() => '');
      throw new Error(`Microsoft Graph error ${res.status}: ${detail.slice(0, 300)}`);
    }
  }

  async *listMessages(folder: Folder, sinceIso: string): AsyncIterable<MailMessage> {
    const params = new URLSearchParams({
      $filter: `receivedDateTime ge ${sinceIso}`,
      $orderby: 'receivedDateTime asc',
      $select: SELECT,
      $top: '50',
    });
    let url: string | undefined = `${GRAPH}/me/mailFolders/${GRAPH_FOLDER[folder]}/messages?${params}`;
    while (url) {
      const page = await this.get(url);
      for (const m of page.value) yield toMailMessage(m, folder);
      url = page['@odata.nextLink'];
    }
  }
}

export function toMailMessage(m: GraphMessage, folder: Folder): MailMessage {
  return {
    graphId: m.id,
    // Graph omits internetMessageId for some drafts/system items; fall back to the stable Graph id.
    internetMessageId: m.internetMessageId || `graph:${m.id}`,
    conversationId: m.conversationId ?? null,
    folder,
    fromName: m.from?.emailAddress?.name ?? '',
    fromAddr: (m.from?.emailAddress?.address ?? '').toLowerCase(),
    subject: m.subject ?? '(no subject)',
    receivedAt: new Date(m.receivedDateTime).toISOString(),
    preview: m.bodyPreview ?? '',
    bodyText: m.body?.contentType === 'text' ? m.body.content : (m.body?.content ?? '').replace(/<[^>]+>/g, ' '),
  };
}
