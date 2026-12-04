import { spawn } from 'node:child_process';
import path from 'node:path';
import { InteractionRequiredAuthError, PublicClientApplication, type AccountInfo } from '@azure/msal-node';
import { DataProtectionScope, PersistenceCachePlugin, PersistenceCreator } from '@azure/msal-node-extensions';

/** Read-only access: Mail.Read never allows sending, moving or deleting mail. */
export const SCOPES = ['Mail.Read', 'User.Read', 'offline_access'];
const AUTHORITY = 'https://login.microsoftonline.com/consumers';

const PAGE = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui;padding:3rem;text-align:center"><h2>${title}</h2><p>${body}</p></body></html>`;

function openInBrowser(url: string): Promise<void> {
  // rundll32 avoids shell parsing of '&' in the URL.
  const child =
    process.platform === 'win32'
      ? spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.unref();
  return Promise.resolve();
}

export interface AuthStatus {
  configured: boolean;
  connected: boolean;
  account: string | null;
  pending: boolean;
  error: string | null;
}

export class MailAuth {
  private pca: Promise<PublicClientApplication> | null = null;
  private pending: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly clientId: string,
    private readonly dataDir: string,
  ) {}

  private client(): Promise<PublicClientApplication> {
    if (!this.clientId) throw new Error('MS_CLIENT_ID is not set. Follow the README setup and add it to .env.');
    this.pca ??= PersistenceCreator.createPersistence({
      cachePath: path.join(this.dataDir, 'msal-cache.bin'),
      dataProtectionScope: DataProtectionScope.CurrentUser,
      serviceName: 'job-tracker',
      accountName: 'msal-cache',
      usePlaintextFileOnLinux: false,
    }).then(
      (persistence) =>
        new PublicClientApplication({
          auth: { clientId: this.clientId, authority: AUTHORITY },
          cache: { cachePlugin: new PersistenceCachePlugin(persistence) },
        }),
    );
    return this.pca;
  }

  private async account(): Promise<AccountInfo | null> {
    const accounts = await (await this.client()).getTokenCache().getAllAccounts();
    return accounts[0] ?? null;
  }

  async status(): Promise<AuthStatus> {
    const base = { configured: !!this.clientId, pending: !!this.pending, error: this.lastError };
    if (!this.clientId) return { ...base, connected: false, account: null };
    const account = await this.account().catch(() => null);
    return { ...base, connected: !!account, account: account?.username ?? null };
  }

  /** Starts the browser sign-in in the background; poll status() for the result. */
  connect(): void {
    if (this.pending) return;
    this.lastError = null;
    this.pending = (async () => {
      const pca = await this.client();
      await pca.acquireTokenInteractive({
        scopes: SCOPES,
        prompt: 'select_account',
        openBrowser: openInBrowser,
        successTemplate: PAGE('Outlook connected', 'You can close this tab and go back to Job Tracker.'),
        errorTemplate: PAGE('Sign-in failed', 'Close this tab and try again from Job Tracker.'),
      });
    })()
      .catch((err: Error) => {
        this.lastError = err.message;
      })
      .finally(() => {
        this.pending = null;
      });
  }

  async disconnect(): Promise<void> {
    const pca = await this.client();
    const cache = pca.getTokenCache();
    for (const account of await cache.getAllAccounts()) await cache.removeAccount(account);
  }

  async getAccessToken(): Promise<string> {
    const pca = await this.client();
    const account = await this.account();
    if (!account) throw new Error('Outlook is not connected. Open Settings and click "Connect Outlook".');
    try {
      return (await pca.acquireTokenSilent({ account, scopes: SCOPES })).accessToken;
    } catch (err) {
      if (err instanceof InteractionRequiredAuthError) {
        throw new Error('Outlook sign-in expired. Open Settings and click "Connect Outlook" again.');
      }
      throw err;
    }
  }
}
