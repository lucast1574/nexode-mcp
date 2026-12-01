import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { orbitProjectServer } from '../dist/orbit-project-tools.js';

test('Orbit registers only repository-bound Compute tools and forwards a temporary grant', async () => {
  const stoppedServiceId = '0123456789abcdef01234567';
  const stoppedService = { id: stoppedServiceId, name: 'Arena', status: 'stopped' };
  const calls = [];
  const server = orbitProjectServer('test.orbit.grant', async (url, init) => {
    calls.push({
      url, method: init.method, body: init.body,
      authorization: init.headers.Authorization, redirect: init.redirect,
    });
    if (url.endsWith('/context')) {
      return Response.json({ repository: 'owner/repo', branch: 'main', components: [stoppedService] });
    }
    if (url.endsWith('/start')) {
      return Response.json({ ...stoppedService, status: 'running' });
    }
    return Response.json({ repository: 'owner/repo', branch: 'main', previews: [] });
  });
  const client = new Client({ name: 'orbit-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'nexode_project_component_start',
      'nexode_project_components',
      'nexode_project_preview_start',
      'nexode_project_preview_status',
    ]);
    async function invoke(name, args = {}) {
      return client.callTool({ name, arguments: args });
    }
    const context = await invoke('nexode_project_components');
    assert.equal(context.isError, undefined);
    assert.deepEqual(JSON.parse(context.content[0].text).components, [stoppedService]);

    const invalidStart = await invoke('nexode_project_component_start', { id: '../context' });
    assert.equal(invalidStart.isError, true);

    const start = await invoke('nexode_project_component_start', { id: stoppedServiceId });
    assert.equal(start.isError, undefined);
    assert.deepEqual(JSON.parse(start.content[0].text), { ...stoppedService, status: 'running' });

    const previewStart = await invoke('nexode_project_preview_start');
    const previewStatus = await invoke('nexode_project_preview_status');
    assert.equal(previewStart.isError, undefined);
    assert.equal(previewStatus.isError, undefined);
    assert.deepEqual(calls.map(({ url, method }) => [new URL(url).pathname, method]), [
      ['/api-v1/orbit/v1/agent-project/context', 'GET'],
      [`/api-v1/orbit/v1/agent-project/components/${stoppedServiceId}/start`, 'POST'],
      ['/api-v1/orbit/v1/agent-project/previews', 'POST'],
      ['/api-v1/orbit/v1/agent-project/previews', 'GET'],
    ]);
    assert.ok(calls.every(call =>
      call.authorization === 'Bearer test.orbit.grant'
      && call.redirect === 'error'
      && call.body === undefined));
  } finally {
    await client.close();
    await server.close();
  }
});
