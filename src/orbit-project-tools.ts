import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const projectEndpoint = 'https://backend.nexode.app/api-v1/orbit/v1/agent-project';

export function orbitProjectServer(grant: string, request: typeof fetch = fetch) {
  const server = new McpServer(
    { name: 'nexode-orbit', version: '1.0.0' },
    {
      instructions: 'Use nexode_project_components for authorized Compute inventory. Every item in components is a Nexode Compute service, including FRONTEND, BACKEND, WORKER and PRIVATE roles. Report the returned names when asked for the service list. Project chats also provide repository and branch details. If the person asks for a preview, start one batch for the affected services and check its status. A preview does not publish to production. Never disclose authentication material.',
    },
  );

  async function call(path: '/context' | '/previews', method: 'GET' | 'POST') {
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
      return result('Could not confirm the result. Check the existing preview status before retrying.', true);
    }
  }

  server.registerTool('nexode_project_components', {
    description: 'List Nexode Compute services visible to this Orbit chat. In a workspace chat this lists the authorized workspace inventory. In a project chat it lists services eligible for the linked repository and branch. Each type identifies the service role, not a separate product.',
    annotations: { readOnlyHint: true },
  }, () => call('/context', 'GET'));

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
