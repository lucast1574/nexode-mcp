import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { orbitProjectServer } from '../dist/orbit-project-tools.js';

test('Orbit registers only repository-bound Compute tools and forwards a temporary grant', async () => {
  const calls = [];
  const server = orbitProjectServer('test.orbit.grant', async (url, init) => {
    calls.push({ url, method: init.method, authorization: init.headers.Authorization, redirect: init.redirect });
    return Response.json({ repository: 'owner/repo', branch: 'main', previews: [] });
  });
  const client = new Client({ name: 'orbit-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'nexode_project_components',
      'nexode_project_preview_start',
      'nexode_project_preview_status',
    ]);
    for (const tool of tools) {
      const result = await client.callTool({ name: tool.name, arguments: {} });
      assert.equal(result.isError, undefined);
      assert.equal(JSON.parse(result.content[0].text).repository, 'owner/repo');
    }
    assert.deepEqual(calls.map(({ url, method }) => [new URL(url).pathname, method]), [
      ['/api-v1/orbit/v1/agent-project/context', 'GET'],
      ['/api-v1/orbit/v1/agent-project/previews', 'POST'],
      ['/api-v1/orbit/v1/agent-project/previews', 'GET'],
    ]);
    assert.ok(calls.every(call =>
      call.authorization === 'Bearer test.orbit.grant' && call.redirect === 'error'));
  } finally {
    await client.close();
    await server.close();
  }
});
