import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { connectLocalGithub, localGithubToken } from './github.js';
import { apiConfig, request } from './api.js';

/*
 * `nexode-mcp github`: connect the GitHub CLI account of this PC to Nexode without an API key.
 *
 * For the remote MCP (backend.nexode.app/mcp, OAuth), which cannot read local files. It signs in
 * with the same OAuth server, in the browser: PKCE, a loopback redirect to this process
 * (RFC 8252), access limited to me:read and compute. Then it reads `gh auth token` and sends it straight
 * to the official Nexode API, never through the chat or the model, and revokes the grant at the
 * end so no Nexode credential stays behind. With NEXODE_API_KEY set it uses that key instead.
 */

export const NEXODE_ISSUER = 'https://backend.nexode.app';
const SDK_BASE = `${NEXODE_ISSUER}/api-v1/sdk/v1`;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

type Json = Record<string, unknown>;

const base64url = (bytes: Buffer) => bytes.toString('base64url');
export const pkceChallenge = (verifier: string) => base64url(createHash('sha256').update(verifier).digest());

async function postJson(url: string, body: Json): Promise<Json> {
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({})) as Json;
  if (!response.ok) throw new Error(`Nexode ${response.status}: ${String(data.error_description || data.error || 'request failed')}`);
  return data;
}

async function postForm(url: string, form: Record<string, string>): Promise<Json> {
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form),
  });
  const data = await response.json().catch(() => ({})) as Json;
  if (!response.ok) throw new Error(`Nexode ${response.status}: ${String(data.error_description || data.error || 'request failed')}`);
  return data;
}

/** Calls the Nexode SDK with a bearer token, for connectLocalGithub. */
function sdkWith(token: string) {
  return async (path: string, init: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {}) => {
    const response = await fetch(`${SDK_BASE}${path}`, {
      method: init.method || 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const raw = await response.text();
    let data: unknown;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
    if (!response.ok) {
      const message = typeof data === 'object' && data !== null && 'message' in data ? String((data as Json).message) : `request failed`;
      throw new Error(`Nexode ${response.status}: ${message}`);
    }
    return data;
  };
}

export function openBrowser(url: string) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    // The URL is printed too, so a missing opener only costs a copy and paste.
  }
}

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title>`
  + `<body style="font-family:system-ui;background:#0f0f10;color:#eee;display:grid;place-items:center;height:100vh;margin:0">`
  + `<div style="text-align:center"><h1 style="font-weight:500">${title}</h1><p style="color:#aaa">${body}</p></div>`;

/** Waits on the loopback server for the authorization response. */
function waitForCode(server: Server, state: string): Promise<{ code: string; iss: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Nexode sign-in timed out. Run the command again.')), LOGIN_TIMEOUT_MS);
    server.on('request', (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (url.searchParams.get('state') !== state || (!code && !error)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Invalid response', 'Close this tab and run the command again.'));
        return;
      }
      clearTimeout(timer);
      if (error) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Not connected', 'Access was denied. You can close this tab.'));
        reject(new Error(error === 'access_denied' ? 'Access was denied in the browser.' : `Nexode sign-in failed: ${error}`));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Nexode is connecting GitHub', 'You can close this tab and go back to your terminal.'));
      resolve({ code: code!, iss: url.searchParams.get('iss') });
    });
  });
}

/** Browser sign-in to Nexode for GitHub connection; returns the tokens and a way to revoke them. */
export async function oauthLogin(log: (line: string) => void, opts: { issuer?: string; open?: (url: string) => void } = {}) {
  const issuer = opts.issuer ?? NEXODE_ISSUER;
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).on('error', reject));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  try {
    const client = await postJson(`${issuer}/oauth/register`, {
      client_name: 'Nexode CLI · GitHub', redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    });
    const clientId = String(client.client_id || '');
    if (!clientId) throw new Error('Nexode did not register the sign-in client.');
    const verifier = base64url(randomBytes(32));
    const state = base64url(randomBytes(16));
    const authorize = new URL(`${issuer}/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
      code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256',
      scope: 'me:read compute:read compute:write', resource: `${issuer}/mcp`,
    }).toString();
    log('Approve the connection in your browser. If it did not open, visit:');
    log(authorize.toString());
    (opts.open ?? openBrowser)(authorize.toString());
    const { code, iss } = await waitForCode(server, state);
    if (iss !== null && iss !== issuer) throw new Error('The sign-in response came from an unexpected issuer.');
    const tokens = await postForm(`${issuer}/oauth/token`, {
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId,
      code_verifier: verifier, resource: `${issuer}/mcp`,
    });
    const access = String(tokens.access_token || '');
    if (!access) throw new Error('Nexode did not return an access token.');
    const refresh = typeof tokens.refresh_token === 'string' ? tokens.refresh_token : '';
    const revoke = async () => {
      // Revoking the refresh token ends the whole grant; the access token goes with it.
      await postForm(`${issuer}/oauth/revoke`, { token: refresh || access, client_id: clientId }).catch(() => undefined);
    };
    return { access, revoke };
  } finally {
    server.close();
  }
}

/** Entry point of `nexode-mcp github`. Returns the process exit code. */
export async function githubCommand(log: (line: string) => void = line => console.error(line)): Promise<number> {
  try {
    let result;
    if (process.env.NEXODE_API_KEY?.trim()) {
      result = await connectLocalGithub({ config: apiConfig, readToken: localGithubToken, api: request });
    } else {
      // Check gh before opening the browser, so a missing login fails fast.
      await localGithubToken();
      const { access, revoke } = await oauthLogin(log);
      try {
        result = await connectLocalGithub({ config: () => ({ base: SDK_BASE, key: access }), readToken: localGithubToken, api: sdkWith(access) });
      } finally {
        await revoke();
      }
    }
    log(`GitHub connected to Nexode as ${result.username}.`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    log((error as Error).message);
    return 1;
  }
}
