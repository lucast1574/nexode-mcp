import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const projectEndpoint = 'https://backend.nexode.app/api-v1/orbit/v1/agent-project';

type ProjectPath = '/context' | '/previews' | `/components/${string}/start`;

export function orbitProjectServer(grant: string, request: typeof fetch = fetch) {
  const server = new McpServer(
    { name: 'nexode-orbit', version: '1.0.0' },
    {
      instructions: 'Use nexode_project_components for authorized Compute inventory, including stopped services. Report the names and statuses returned by the inventory. In a project chat, use nexode_project_component_start only when the person explicitly asks to start an existing production service. Confirm its current status in the inventory. For a preview request, start one isolated preview batch and check its status. Keep authentication material private.',
    },
  );

  async function call(path: ProjectPath, method: 'GET' | 'POST') {
    const result = (text: string, isError = false) => ({
      content: [{ type: 'text' as const, text }],
      ...(isError ? { isError: true } : {}),
    });
    try {
      const response = await request(projectEndpoint + path, {
        method,
        headers: { Authorization: `Bearer ${grant}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(method === 'POST' ? 90_000 : 15_000),
      });
      const body: unknown = await response.json();
      if (!response.ok) {
        const code = body && typeof body === 'object' && 'i18nKey' in body &&
          typeof body.i18nKey === 'string' && /^[a-zA-Z0-9]+$/.test(body.i18nKey)
          ? ` ${body.i18nKey}.` : '';
        return result(`Nexode returned HTTP ${response.status}.${code}`, true);
      }
      return result(JSON.stringify(body));
    } catch {
      const check = path === '/previews'
        ? 'the existing preview status'
        : 'the service status with nexode_project_components';
      return result(`Could not confirm the result. Check ${check} before retrying.`, true);
    }
  }

  server.registerTool('nexode_project_components', {
    description: 'List the authorized Nexode Compute services and their current statuses, including stopped services. In a project chat, the inventory is limited to the linked repository and branch. Each type identifies the Compute service role.',
    annotations: { readOnlyHint: true },
  }, () => call('/context', 'GET'));

  server.registerTool('nexode_project_component_start', {
    description: 'Start an existing stopped production Compute service in this Orbit project when the person explicitly requests it. Use the exact service ID from nexode_project_components. Returns the status Nexode reports for that service.',
    inputSchema: { id: z.string().regex(/^[a-f0-9]{24}$/, 'Expected a Nexode Compute service ID') },
    annotations: { destructiveHint: false },
  }, ({ id }) => call(`/components/${id}/start`, 'POST'));

  server.registerTool('nexode_project_preview_start', {
    description: 'Start isolated temporary previews for the affected project components on the authorized published branch. Use when the user asks for a preview. Returns one result per affected service; a compiling service does not yet have a ready URL.',
    annotations: { destructiveHint: false, idempotentHint: true },
  }, () => call('/previews', 'POST'));

  server.registerTool('nexode_project_preview_status', {
    description: 'Get progress and protected URLs for the previews requested during this agent turn.',
    annotations: { readOnlyHint: true },
  }, () => call('/previews', 'GET'));
  return server;
}
