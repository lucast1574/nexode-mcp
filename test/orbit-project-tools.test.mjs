import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { orbitProjectServer } from '../dist/orbit-project-tools.js';

const testGrant = 'test.orbit.grant';

async function withOrbitClient(request, verify) {
  const server = orbitProjectServer(testGrant, request);
  const client = new Client({ name: 'orbit-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await verify(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('Orbit registers only scoped Compute and database tools and forwards a temporary grant', async () => {
  const stoppedServiceId = '0123456789abcdef01234567';
  const stoppedService = { id: stoppedServiceId, name: 'Arena', status: 'stopped' };
  const calls = [];
  await withOrbitClient(async (url, init) => {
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
  }, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'nexode_project_component_start',
      'nexode_project_components',
      'nexode_project_preview_start',
      'nexode_project_preview_status',
      'nexode_workspace_database_browse',
      'nexode_workspace_database_propose_edit',
      'nexode_workspace_databases',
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
      call.authorization === `Bearer ${testGrant}`
      && call.redirect === 'error'
      && call.body === undefined));
  });
});

test('Orbit browses an authorized database page and only proposes a targeted field edit', async () => {
  const id = '0123456789abcdef01234567';
  const otherId = '0123456789abcdef01234568';
  const database = { id, name: 'Arena', type: 'postgres', status: 'running' };
  const collection = 'tasks & notes';
  const edit = { collection, key: { id: 7 }, field: 'description', value: null };
  const proposal = {
    proposalId: '0123456789abcdef01234599',
    expiresAt: '2026-12-01T00:00:00.000Z',
    database,
    ...edit,
  };
  const calls = [];
  await withOrbitClient(async (target, init) => {
    const url = new URL(target);
    calls.push({
      path: url.pathname,
      search: Object.fromEntries(url.searchParams),
      method: init.method,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      contentType: init.headers['Content-Type'],
      authorization: init.headers.Authorization,
    });
    if (url.pathname.includes(otherId)) {
      return Response.json(
        { i18nKey: 'forbidden', message: 'Unexpected internal connection details' },
        { status: 403 },
      );
    }
    if (url.pathname.endsWith('/databases')) return Response.json({ data: [database] });
    if (url.pathname.endsWith('/proposals')) return Response.json(proposal);
    return Response.json({ primaryKey: ['id'], offset: 25, rows: [{ id: 7, description: 'A note' }] });
  }, async client => {
    const invoke = (name, args = {}) => client.callTool({ name, arguments: args });
    const inventory = await invoke('nexode_workspace_databases');
    assert.deepEqual(JSON.parse(inventory.content[0].text), { data: [database] });

    for (const offset of [-1, 10001, 1.5]) {
      const invalidPage = await invoke('nexode_workspace_database_browse', { id, collection, offset });
      assert.equal(invalidPage.isError, true);
    }
    const page = await invoke('nexode_workspace_database_browse', { id, collection, offset: 25 });
    assert.deepEqual(JSON.parse(page.content[0].text).rows, [{ id: 7, description: 'A note' }]);
    await invoke('nexode_workspace_database_browse', { id });

    const denied = await invoke('nexode_workspace_database_browse', { id: otherId });
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0].text, 'Nexode returned HTTP 403. forbidden.');

    for (const invalid of [
      { ...edit, key: {} },
      { ...edit, key: { id: { $ne: 7 } } },
      { ...edit, key: { id: Number.MAX_SAFE_INTEGER + 1 } },
      { ...edit, field: '' },
      { ...edit, value: 'a'.repeat(4000) },
      { ...edit, value: { nested: false } },
      { ...edit, value: undefined },
    ]) {
      const result = await invoke('nexode_workspace_database_propose_edit', { id, ...invalid });
      assert.equal(result.isError, true);
    }
    const pending = await invoke('nexode_workspace_database_propose_edit', { id, ...edit });
    assert.equal(pending.isError, undefined);
    assert.deepEqual(JSON.parse(pending.content[0].text), proposal);

    const apply = await invoke('nexode_workspace_database_apply_edit', { id: proposal.proposalId });
    assert.equal(apply.isError, true);
    assert.deepEqual(calls.map(({ path, search, method, body }) => [path, search, method, body]), [
      ['/api-v1/orbit/v1/agent-project/databases', {}, 'GET', undefined],
      [`/api-v1/orbit/v1/agent-project/databases/${id}/browser`, { offset: '25', collection }, 'GET', undefined],
      [`/api-v1/orbit/v1/agent-project/databases/${id}/browser`, { offset: '0' }, 'GET', undefined],
      [`/api-v1/orbit/v1/agent-project/databases/${otherId}/browser`, { offset: '0' }, 'GET', undefined],
      [`/api-v1/orbit/v1/agent-project/databases/${id}/browser/proposals`, {}, 'POST', edit],
    ]);
    assert.equal(calls.at(-1).contentType, 'application/json');
    assert.ok(calls.every(call => call.authorization === `Bearer ${testGrant}`));
  });
});
