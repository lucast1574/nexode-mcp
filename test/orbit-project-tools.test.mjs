import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { orbitProjectServer } from '../dist/orbit-project-tools.js';

const testGrant = 'test.orbit.grant';

async function withOrbitClient(request, verify, grant = testGrant) {
  const server = orbitProjectServer(grant, request);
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

test('Orbit registers only scoped tools and forwards a temporary grant', async () => {
  const stoppedServiceId = '0123456789abcdef01234567';
  const stoppedService = { id: stoppedServiceId, name: 'Arena', status: 'stopped' };
  const calls = [];
  await withOrbitClient(async (url, init) => {
    calls.push({
      url, method: init.method, body: init.body,
      authorization: init.headers.Authorization, redirect: init.redirect,
    });
    if (url.endsWith('/context')) {
      return Response.json({ repository: 'owner/repo', branch: 'main', sponsorshipActive: true, components: [stoppedService] });
    }
    if (url.endsWith('/start')) {
      return Response.json({ ...stoppedService, status: 'running' });
    }
    throw new Error('Unexpected Orbit action');
  }, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'nexode_project_component_deploy',
      'nexode_project_component_start',
      'nexode_project_components',
      'nexode_project_production_status',
      'nexode_project_source_files',
      'nexode_project_source_publish',
      'nexode_project_source_read',
      'nexode_workspace_database_browse',
      'nexode_workspace_database_propose_delete',
      'nexode_workspace_database_propose_edit',
      'nexode_workspace_databases',
      'nexode_workspace_propose_resource',
    ]);
    async function invoke(name, args = {}) {
      return client.callTool({ name, arguments: args });
    }
    const context = await invoke('nexode_project_components');
    assert.equal(context.isError, undefined);
    const inventory = JSON.parse(context.content[0].text);
    assert.deepEqual(inventory.components, [stoppedService]);
    assert.equal(inventory.sponsorshipActive, true);

    const invalidStart = await invoke('nexode_project_component_start', { id: '../context' });
    assert.equal(invalidStart.isError, true);

    const start = await invoke('nexode_project_component_start', { id: stoppedServiceId });
    assert.equal(start.isError, undefined);
    assert.deepEqual(JSON.parse(start.content[0].text), { ...stoppedService, status: 'running' });

    const previewStart = await invoke('nexode_project_preview_start');
    assert.equal(previewStart.isError, true);
    assert.deepEqual(calls.map(({ url, method }) => [new URL(url).pathname, method]), [
      ['/api-v1/orbit/v1/agent-project/context', 'GET'],
      [`/api-v1/orbit/v1/agent-project/components/${stoppedServiceId}/start`, 'POST'],
    ]);
    assert.ok(calls.every(call =>
      call.authorization === `Bearer ${testGrant}`
      && call.redirect === 'error'
      && call.body === undefined));
  });
});

test('Orbit sends a resource proposal, never a provisioning request, from the agent tool', async () => {
  const request = { kind: 'database', name: 'orders', engine: 'postgres' };
  const calls = [];
  await withOrbitClient(async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, body: JSON.parse(init.body) });
    return Response.json({ state: 'pending', resource: request });
  }, async client => {
    const result = await client.callTool({ name: 'nexode_workspace_propose_resource', arguments: request });
    assert.equal(JSON.parse(result.content[0].text).state, 'pending');
  });
  assert.deepEqual(calls, [{ path: '/api-v1/orbit/v1/agent-project/resources/proposals', method: 'POST', body: request }]);
});

test('the provisioning grant exposes direct creation instead of proposals', async () => {
  const claims = Buffer.from(JSON.stringify({ canProvisionResources: true })).toString('base64url');
  const grant = `test.${claims}.signature`;
  const input = { kind: 'database', name: 'orders', engine: 'postgres' };
  await withOrbitClient(async (url, init) => {
    assert.equal(new URL(url).pathname, '/api-v1/orbit/v1/agent-project/resources');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${grant}`);
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json({ kind: 'database', status: 'provisioning' });
  }, async client => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some(tool => tool.name === 'nexode_workspace_propose_resource'));
    const result = await client.callTool({ name: 'nexode_workspace_create_resource', arguments: input });
    assert.equal(JSON.parse(result.content[0].text).status, 'provisioning');
  }, grant);
});

test('Orbit finds authorized source files with an optional literal path filter', async () => {
  const name = 'nexode_project_source_files';
  const files = {
    files: ['src/ui/Menu.js', 'src/ui/Menu.css'],
    truncated: true,
  };
  const calls = [];

  await withOrbitClient(async (target, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${testGrant}`);
    calls.push(target);
    return Response.json(files);
  }, async client => {
    const invalid = await client.callTool({ name, arguments: { query: 'a'.repeat(121) } });
    assert.equal(invalid.isError, true);
    assert.deepEqual(calls, []);

    for (const args of [{}, { query: '  src/UI  ' }]) {
      const result = await client.callTool({ name, arguments: args });
      assert.deepEqual(JSON.parse(result.content[0].text), files);
    }

    assert.deepEqual(calls, [
      'https://backend.nexode.app/api-v1/orbit/v1/agent-project/source/files',
      'https://backend.nexode.app/api-v1/orbit/v1/agent-project/source/files?query=src%2FUI',
    ]);
  });
});

test('Orbit reads an authorized source file and publishes a requested replacement', async () => {
  const path = 'src/ui/Menu.js';
  const content = "button.textContent = 'Entrar a la sala';\n";
  const edit = { oldText: 'Entrar a la sala', newText: 'Jugar en cooperativo' };
  const publication = (filePath = path, replacement = edit) => ({
    message: 'Update the lobby button',
    files: [{ path: filePath, edits: [replacement] }],
  });
  const receipt = { commit: 'a'.repeat(40), repository: 'owner/repo', branch: 'main', files: [path] };
  const calls = [];
  await withOrbitClient(async (target, init) => {
    const url = new URL(target);
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url.pathname.endsWith('/source/publish')) return Response.json(receipt);
    if (url.searchParams.get('path') === path) return Response.json({ path, content });
    return Response.json({ i18nKey: 'forbidden', message: 'Unexpected internal connection details' }, { status: 403 });
  }, async client => {
    const invoke = (name, args) => client.callTool({ name, arguments: args });

    for (const unsafePath of ['../Menu.js', '/src/Menu.js', 'src//Menu.js', 'src\\Menu.js', 'src/./Menu.js', '.env', 'src/Menu.js?ref=main']) {
      assert.equal((await invoke('nexode_project_source_read', { path: unsafePath })).isError, true);
      assert.equal((await invoke('nexode_project_source_publish', publication(unsafePath))).isError, true);
    }
    for (const invalidPublication of [
      publication(path, { ...edit, oldText: '' }),
      publication(path, { ...edit, newText: '🎮'.repeat(2049) }),
      publication(path, { ...edit, newText: 'game\0menu' }),
      { ...publication(), message: 'Change\nLobby' },
    ]) {
      assert.equal((await invoke('nexode_project_source_publish', invalidPublication)).isError, true);
    }
    assert.deepEqual(calls, []);

    const read = await invoke('nexode_project_source_read', { path });
    assert.deepEqual(JSON.parse(read.content[0].text), { path, content });
    const forbidden = await invoke('nexode_project_source_read', { path: 'src/unavailable.js' });
    assert.equal(forbidden.isError, true);
    assert.equal(forbidden.content[0].text, 'Nexode returned HTTP 403. forbidden.');

    const result = await invoke('nexode_project_source_publish', { ...publication(), production: false });
    assert.deepEqual(JSON.parse(result.content[0].text), receipt);
    assert.equal((await invoke('nexode_project_source_propose_edit', { ...edit, path, message: publication().message })).isError, true);

    assert.deepEqual(calls.map(({ url, method, body }) => [
      url.pathname, Object.fromEntries(url.searchParams), method, body && JSON.parse(body),
    ]), [
      ['/api-v1/orbit/v1/agent-project/source', { path }, 'GET', undefined],
      ['/api-v1/orbit/v1/agent-project/source', { path: 'src/unavailable.js' }, 'GET', undefined],
      ['/api-v1/orbit/v1/agent-project/source/publish', {}, 'POST', publication()],
    ]);
    assert.equal(calls.at(-1).headers['Content-Type'], 'application/json');
    assert.ok(calls.every(({ url, headers }) =>
      url.origin === 'https://backend.nexode.app' && headers.Authorization === `Bearer ${testGrant}`));
  });
});

test('Orbit publishes new files and replacements in one commit and validates batch bounds', async () => {
  const name = 'nexode_project_source_publish';
  const batch = {
    message: 'Polish the lobby',
    files: [
      { path: 'src/ui/Menu.js', edits: [
        { oldText: 'Entrar a la sala', newText: 'Jugar en cooperativo' },
        { oldText: 'Elige modo', newText: 'Elige un modo' },
      ] },
      { path: 'src/ui/Menu.css', content: '.menu { margin: 6px; }\n' },
    ],
  };
  const exactLimit = { oldText: '🎮'.repeat(2048), newText: '🏠'.repeat(2048) };
  const edits = Array.from({ length: 9 }, (_, index) => ({ oldText: `old ${index}`, newText: `new ${index}` }));
  const file = (index, replacements = [edits[0]]) => ({ path: `src/file${index}.js`, edits: replacements });
  const limitBatch = { ...batch, files: [file(0, [exactLimit]), { path: 'index.html', content: '🎮'.repeat(4096) }] };
  const calls = [];
  const receipt = { commit: 'b'.repeat(40), repository: 'owner/repo', branch: 'main' };

  await withOrbitClient(async (target, init) => {
    assert.equal(target, 'https://backend.nexode.app/api-v1/orbit/v1/agent-project/source/publish');
    assert.equal(init.method, 'POST');
    const input = JSON.parse(init.body);
    calls.push(input);
    return Response.json({ ...receipt, files: input.files.map(file => file.path) });
  }, async client => {
    const { tools } = await client.listTools();
    const { inputSchema: schema, annotations } = tools.find(tool => tool.name === name);
    assert.deepEqual(annotations, { readOnlyHint: false, destructiveHint: true });
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, ['message', 'files']);
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.files.maxItems, 8);
    const fileSchemas = schema.properties.files.items.anyOf;
    assert.equal(fileSchemas.find(file => file.properties.edits).properties.edits.maxItems, 8);
    assert.deepEqual(fileSchemas.find(file => file.properties.content).required, ['path', 'content']);

    const invoke = args => client.callTool({ name, arguments: args });
    for (const invalid of [
      { message: batch.message },
      { message: batch.message, path: 'src/ui/Menu.js', oldText: 'Entrar a la sala' },
      { ...batch, path: 'src/ui/Menu.js', oldText: 'Entrar a la sala', newText: 'Jugar en cooperativo' },
      { ...batch, files: [] },
      { ...batch, files: [file(0, [])] },
      { ...batch, files: Array.from({ length: 9 }, (_, index) => file(index)) },
      { ...batch, files: [file(0, edits)] },
      { ...batch, files: [0, 1, 2, 3].map(index => file(index, edits.slice(0, index === 3 ? 1 : 8))) },
      { ...batch, files: [file(0), { path: file(0).path, content: 'duplicate' }] },
      { ...batch, files: [{ ...file(0), path: '../Menu.js' }] },
      { ...batch, files: [{ path: '../index.html', content: 'unsafe path' }] },
      { ...batch, files: [{ ...file(0), content: 'ambiguous edit' }] },
      { ...batch, files: [{ path: 'index.html', content: 'bad\0text' }] },
      { ...limitBatch, files: [...limitBatch.files, file(2, [{ oldText: 'x', newText: '' }])] },
    ]) {
      assert.equal((await invoke(invalid)).isError, true);
    }
    assert.deepEqual(calls, []);
    const result = await invoke({ ...batch, production: false });
    assert.deepEqual(JSON.parse(result.content[0].text), { ...receipt, files: batch.files.map(file => file.path) });
    assert.equal((await invoke({ ...limitBatch, production: false })).isError, undefined);
    assert.deepEqual(calls, [batch, limitBatch]);
  });
});

test('Orbit deploys the commit returned when publishing the initial static site', async () => {
  const files = [
    { path: 'index.html', content: '<h1>Nexode Arena</h1>' },
    { path: 'Dockerfile', content: 'FROM nginx:alpine\nCOPY index.html /usr/share/nginx/html/index.html\n' },
  ];
  const commit = 'b'.repeat(40);
  const project = { repository: 'owner/repo', branch: 'main', commit };
  const deployment = {
    ...project,
    component: { id: '0123456789abcdef01234567', status: 'deploying', url: 'https://arena.nexode.app' },
    created: true,
  };
  const calls = [];
  await withOrbitClient(async (target, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${testGrant}`);
    assert.equal(init.headers['Content-Type'], 'application/json');
    const path = new URL(target).pathname;
    calls.push([path, JSON.parse(init.body)]);
    return Response.json(path.endsWith('/source/publish')
      ? { ...project, files: files.map(file => file.path) }
      : deployment);
  }, async client => {
    const publish = { message: 'Create the Arena home page', files };
    const publication = await client.callTool({ name: 'nexode_project_source_publish', arguments: publish });
    const published = JSON.parse(publication.content[0].text);
    assert.deepEqual(published, { ...project, files: ['index.html', 'Dockerfile'] });

    const deploy = args => client.callTool({ name: 'nexode_project_component_deploy', arguments: args });
    assert.equal((await deploy({ commit: 'main' })).isError, true);
    assert.equal((await deploy({ commit, branch: 'unrelated' })).isError, true);
    assert.deepEqual(JSON.parse(publication.content[1].text), deployment);
    assert.deepEqual(calls, [
      ['/api-v1/orbit/v1/agent-project/source/publish', publish],
      ['/api-v1/orbit/v1/agent-project/components/deploy', { commit }],
    ]);
  });
});

test('Orbit proposes one exact deletion without applying it', async () => {
  const record = { id: 'a'.repeat(24), collection: 'customers', key: { id: 17 } };
  const requests = [];
  await withOrbitClient(async (url, options) => {
    requests.push([new URL(url).pathname, options.method, JSON.parse(options.body)]);
    return Response.json({ proposalId: 'b'.repeat(24), operation: 'delete' });
  }, async (client) => {
    const result = await client.callTool({ name: 'nexode_workspace_database_propose_delete', arguments: record });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).operation, 'delete');
  });
  assert.deepEqual(requests, [[
    `/api-v1/orbit/v1/agent-project/databases/${record.id}/browser/proposals`,
    'POST', { collection: record.collection, key: record.key, operation: 'delete' },
  ]]);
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

test('an executing Orbit agent can connect a database without passing credentials', async () => {
  const id = '000000000000000000000001';
  const serviceId = '000000000000000000000002';
  const key = 'DATABASE_URL';
  const path = `/api-v1/orbit/v1/agent-project/databases/${id}/connection`;
  const claims = Buffer.from(JSON.stringify({ canProvisionResources: true })).toString('base64url');
  const grant = `test.${claims}.signature`;
  const targets = { defaultKey: key, services: [{ id: serviceId, name: 'Backend', status: 'running' }] };
  const receipt = { databaseId: id, serviceId, key, requiresRedeploy: true };
  const calls = [];
  await withOrbitClient(async (url, init) => {
    assert.equal(new URL(url).pathname, path);
    assert.equal(init.headers.Authorization, `Bearer ${grant}`);
    calls.push(init.method);
    if (init.method === 'GET') return Response.json(targets);
    assert.deepEqual(JSON.parse(init.body), { serviceId, key });
    return Response.json(receipt);
  }, async client => {
    const listed = await client.callTool({ name: 'nexode_workspace_database_connection_targets', arguments: { id } });
    assert.deepEqual(JSON.parse(listed.content[0].text), targets);
    const connected = await client.callTool({ name: 'nexode_workspace_database_connect', arguments: { id, serviceId, key } });
    assert.deepEqual(JSON.parse(connected.content[0].text), receipt);
  }, grant);
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('project owners can change custom environment variables without echoing the value', async () => {
  const id = '000000000000000000000001';
  const claims = Buffer.from(JSON.stringify({ kind: 'project', canProvisionResources: true })).toString('base64url');
  const calls = [];
  await withOrbitClient(async (url, init) => {
    assert.equal(new URL(url).pathname, `/api-v1/orbit/v1/agent-project/components/${id}/environment`);
    calls.push(init.method);
    if (init.method === 'GET') return Response.json({ keys: ['FEATURE_ENABLED'] });
    assert.deepEqual(JSON.parse(init.body), { action: 'edit', key: 'FEATURE_ENABLED', value: 'true' });
    return Response.json({ key: 'FEATURE_ENABLED', action: 'edit', requiresRedeploy: true });
  }, async client => {
    assert.equal((await client.callTool({ name: 'nexode_project_environment_keys', arguments: { id } })).isError, undefined);
    const result = await client.callTool({
      name: 'nexode_project_environment_change', arguments: { id, action: 'edit', key: 'FEATURE_ENABLED', value: 'true' },
    });
    assert.deepEqual(JSON.parse(result.content[0].text), { key: 'FEATURE_ENABLED', action: 'edit', requiresRedeploy: true });
  }, `test.${claims}.signature`);
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('Orbit exposes project domains and limits Cloudflare actions to provisioning grants', async () => {
  const id = '000000000000000000000001';
  const host = 'app.example.com';
  const base = '/api-v1/orbit/v1/agent-project/domains';
  for (const canProvisionResources of [false, true]) {
    const claims = Buffer.from(JSON.stringify({ kind: 'project', canProvisionResources })).toString('base64url');
    await withOrbitClient(async (url, init) => {
      const target = new URL(url);
      if (target.pathname === base) return Response.json({ services: [{ id, domains: [{ host }] }] });
      if (target.pathname === base + '/cloudflare') return Response.json({ zones: [{ name: 'example.com', active: true }] });
      assert.equal(target.pathname, base + '/' + id);
      if (init.method === 'GET') {
        assert.equal(target.searchParams.get('host'), host);
        return Response.json({ host, ready: true });
      }
      assert.deepEqual(JSON.parse(init.body), { host, action: 'attach' });
      return Response.json({ host, status: 'dns_pending' });
    }, async client => {
      const { tools } = await client.listTools();
      const names = tools.map(tool => tool.name);
      assert.ok(names.includes('nexode_project_domains'));
      assert.equal(names.includes('nexode_project_domain_change'), canProvisionResources);
      assert.equal(names.includes('nexode_project_cloudflare_zones'), canProvisionResources);
      const checked = await client.callTool({ name: 'nexode_project_domain_check', arguments: { id, host } });
      assert.equal(JSON.parse(checked.content[0].text).ready, true);
      if (!canProvisionResources) return;
      const changed = await client.callTool({
        name: 'nexode_project_domain_change', arguments: { id, host, action: 'attach' },
      });
      assert.equal(JSON.parse(changed.content[0].text).status, 'dns_pending');
    }, `test.${claims}.signature`);
  }
});
