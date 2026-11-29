import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { test } from 'node:test';
import { checkPublicConnection } from '../dist/domain-tools.js';

test('public connection checks pin the HTTPS probe to matching DNS and omit addresses and raw failures', async t => {
  const host = 'app.example.com';
  const targetAddress = '192.0.2.20';
  let observed = [];
  let ipv6 = [];
  let responseStatus = 200;
  t.mock.method(Resolver.prototype, 'resolve4', async name => name === 'nodes.nexode.app.' ? [targetAddress] : observed);
  t.mock.method(Resolver.prototype, 'resolve6', async name => name === 'nodes.nexode.app.' ? [] : ipv6);
  const probe = t.mock.method(https, 'get', (options, callback) => {
    assert.equal(options.hostname, targetAddress);
    assert.equal(options.servername, host);
    assert.deepEqual(options.headers, { Host: host });
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.path, '/health');
    assert.ok(options.checkServerIdentity(host, { subjectaltname: 'DNS:other.example.com' }));
    const request = new EventEmitter();
    queueMicrotask(() => {
      if (responseStatus === null) request.emit('error', new Error(`Could not reach ${targetAddress}`));
      else callback({ statusCode: responseStatus, destroy() {} });
    });
    return request;
  });

  assert.equal((await checkPublicConnection(host, '/health')).dns, 'no_records');
  observed = [targetAddress];
  ipv6 = ['2001:db8::1'];
  assert.equal((await checkPublicConnection(host, '/health')).dns, 'target_mismatch');
  assert.equal(probe.mock.callCount(), 0);
  ipv6 = [];
  assert.deepEqual(await checkPublicConnection(host, '/health'), {
    dns: 'matches_nexode', https: 'valid', http_statuses: [200], connected: true,
  });
  responseStatus = 404;
  assert.deepEqual(await checkPublicConnection(host, '/health'), {
    dns: 'matches_nexode', https: 'valid', http_statuses: [404], connected: false,
  });
  responseStatus = null;
  assert.deepEqual(await checkPublicConnection(host, '/health'), {
    dns: 'matches_nexode', https: 'failed', http_statuses: [], connected: false,
  });
});
