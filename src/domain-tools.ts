import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { request } from './api.js';

const target = 'nodes.nexode.app';
const id = z.string().regex(/^[a-f\d]{24}$/i);
const hostname = z.string().trim().toLowerCase().max(253)
  .regex(/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/)
  .refine(host => !isIP(host), 'Use a DNS hostname');
const externalDomain = z.object({
  domain: hostname,
  source: z.literal('external'),
  status: z.enum(['pending_verification', 'active']),
  verification: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }).nullable(),
});
const workspaceDomain = z.discriminatedUnion('source', [
  externalDomain,
  z.object({ source: z.literal('nexode'), domain: hostname, status: z.string(), dns_status: z.string().nullish() }),
]);
const computeRoutes = z.object({
  data: z.array(z.object({ host: z.string(), https: z.boolean().optional() })),
});

async function readResource(path: string, scope: 'domains:read' | 'compute:read') {
  try {
    return await request(path);
  } catch (error) {
    const status = /^Nexode (\d{3}):/.exec(error instanceof Error ? error.message : '')?.[1];
    if (status === '401' || status === '403') {
      throw new Error(`Nexode ${status}. Check the API key, resource access and ${scope} scope.`);
    }
    if (status === '404') throw new Error('The requested resource was not found in this workspace.');
    throw new Error('Could not read the requested resource from Nexode.');
  }
}

async function loadDomain(domainId: string, host: string) {
  const domain = workspaceDomain.safeParse(await readResource(`/domains/${domainId}`, 'domains:read'));
  if (!domain.success) throw new Error('Expected a domain in this workspace.');
  if (host !== domain.data.domain && !host.endsWith(`.${domain.data.domain}`)) {
    throw new Error('The hostname must be the registered domain or a subdomain of it.');
  }
  return domain.data;
}

async function addresses(resolver: Resolver, host: string) {
  const emptyIfMissing = (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
    throw error;
  };
  const results = await Promise.all([
    resolver.resolve4(`${host}.`).catch(emptyIfMissing),
    resolver.resolve6(`${host}.`).catch(emptyIfMissing),
  ]);
  return [...new Set(results.flat())];
}

function probeHttps(host: string, address: string, path: string): Promise<number | null> {
  return new Promise(resolve => {
    const req = https.get({
      hostname: address,
      servername: host,
      headers: { Host: host },
      path,
      agent: false,
      rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      signal: AbortSignal.timeout(6000),
    }, res => {
      resolve(res.statusCode ?? null);
      res.destroy();
    });
    req.on('error', () => resolve(null));
  });
}

export async function checkPublicConnection(host: string, path: string) {
  // Use public DNS and probe only endpoints shared with the fixed Nexode target.
  // Keep resolved addresses, raw TLS errors and HTTP headers out of tool results.
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const resolved = await Promise.all([addresses(resolver, host), addresses(resolver, target)]).catch(() => null);
  if (!resolved || !resolved[1].length) {
    return { dns: 'lookup_failed', https: 'not_checked', connected: false };
  }
  const [observed, expected] = resolved;
  if (!observed.length || observed.some(address => !expected.includes(address))) {
    return { dns: observed.length ? 'target_mismatch' : 'no_records', https: 'not_checked', connected: false };
  }

  const statuses = await Promise.all(observed.map(address => probeHttps(host, address, path)));
  const httpsValid = statuses.every(status => status !== null);
  const connected = statuses.every(status => status !== null && status >= 200 && status < 400);
  return {
    dns: 'matches_nexode',
    https: httpsValid ? 'valid' : 'failed',
    http_statuses: [...new Set(statuses.filter(status => status !== null))],
    connected,
  };
}

function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export function registerDomainTools(server: McpServer) {
  server.registerTool('nexode_domain_external_dns_instructions', {
    description: 'Return exact DNS records for an owned external domain and one intended hostname. Requires domains:read. Give the user the TXT (when pending) and traffic record as returned. For a root domain select the supported apex type; for Cloudflare select CNAME_FLATTENED and DNS only. If the DNS provider cannot use a hostname target at the root, use a subdomain or a provider with flattening. Use only the returned hostname target.',
    inputSchema: {
      domain_id: id, host: hostname,
      apex_type: z.enum(['ALIAS', 'ANAME', 'CNAME_FLATTENED']).default('ALIAS'),
    },
  }, async ({ domain_id, host, apex_type }) => {
    const domain = await loadDomain(domain_id, host);
    if (domain.source !== 'external') throw new Error('External DNS instructions apply to domains purchased outside Nexode.');
    const apex = host === domain.domain;
    const flattened = apex && apex_type === 'CNAME_FLATTENED';
    return result({
      ownership: domain.status,
      verification: domain.status === 'pending_verification' ? domain.verification : null,
      routing: {
        type: apex && !flattened ? apex_type : 'CNAME',
        name: apex ? '@' : host.slice(0, -(domain.domain.length + 1)),
        hostname: host,
        value: target,
        proxy: 'dns_only',
        ...(flattened ? { flattening: true } : {}),
      },
    });
  });

  server.registerTool('nexode_domain_check_connection', {
    description: 'Check a purchased or verified external domain after HTTPS attachment to an owned Compute. Purchased domains also report managed_dns_status. If public DNS fails while Nexode-managed DNS is pending, use the existing support ticket or get authorization to submit one; do not attempt record or delegation changes to repair it. Requires domains:read and compute:read. Checks public DNS and trusted HTTPS for the exact hostname without following redirects or returning resolved addresses. Use a public path expected to return 2xx or 3xx. State why DNS, ownership, Compute, or HTTPS is pending and report connected only when connected=true.',
    inputSchema: {
      domain_id: id, compute_id: id, host: hostname,
      path: z.string().max(2048).regex(/^\/(?!\/)[!-~]*$/).default('/'),
    },
  }, async ({ domain_id, compute_id, host, path }) => {
    const domain = await loadDomain(domain_id, host);
    const base = {
      hostname: host,
      ownership: domain.status,
      ...(domain.source === 'nexode' ? { managed_dns_status: domain.dns_status ?? null } : {}),
    };
    if (domain.status !== 'active') {
      return result({ ...base, routing: 'not_checked', dns: 'not_checked', https: 'not_checked', connected: false });
    }
    const routes = computeRoutes.safeParse(await readResource(`/compute/${compute_id}/domains`, 'compute:read'));
    if (!routes.success) throw new Error('Nexode returned an invalid Compute route list.');
    const route = routes.data.data.find(route => route.host.toLowerCase() === host && route.https === true);
    if (!route) {
      return result({ ...base, routing: 'https_route_missing', dns: 'not_checked', https: 'not_checked', connected: false });
    }
    return result({ ...base, routing: 'https_route_configured', ...await checkPublicConnection(host, path) });
  });
}
