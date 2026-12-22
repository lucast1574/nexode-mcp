import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { oauthLogin, pkceChallenge } from '../dist/github-login.js';

// A stand-in for the Nexode OAuth server: registration, consent (approved at once), token and revocation.
async function fakeIssuer() {
  const seen = { revoked: [], challenge: '', scope: '', resource: '' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/oauth/register') {
      const body = JSON.parse(raw);
      assert.match(body.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.equal(body.token_endpoint_auth_method, 'none');
      return json(201, { client_id: 'nxc_test', redirect_uris: body.redirect_uris });
    }
    if (url.pathname === '/oauth/authorize') {
      seen.challenge = url.searchParams.get('code_challenge');
      seen.scope = url.searchParams.get('scope');
      seen.resource = url.searchParams.get('resource');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.search = new URLSearchParams({ code: 'code_1', state: url.searchParams.get('state'), iss: issuer }).toString();
      return res.writeHead(302, { Location: back.toString() }).end();
    }
    if (url.pathname === '/oauth/token') {
      const form = new URLSearchParams(raw);
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('code'), 'code_1');
      assert.equal(pkceChallenge(form.get('code_verifier')), seen.challenge);
      return json(200, { access_token: 'nxd_live_access', refresh_token: 'nxd_rt_refresh', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/oauth/revoke') {
      seen.revoked.push(new URLSearchParams(raw).get('token'));
      return res.writeHead(200).end();
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}`;
  return { issuer, seen, close: () => server.close() };
}

test('signs in through the browser with PKCE and a loopback redirect, then revokes the grant', async () => {
  const fake = await fakeIssuer();
  try {
    // The "browser" follows the consent redirect back to the CLI's loopback server.
    const open = url => { fetch(url).catch(() => undefined); };
    const { access, revoke } = await oauthLogin(() => undefined, { issuer: fake.issuer, open });
    assert.equal(access, 'nxd_live_access');
    assert.equal(fake.seen.scope, 'me:read compute:read compute:write');
    assert.equal(fake.seen.resource, `${fake.issuer}/mcp`);
    await revoke();
    assert.deepEqual(fake.seen.revoked, ['nxd_rt_refresh']);
  } finally {
    fake.close();
  }
});

test('a callback with the wrong state is refused, and a denial ends the sign-in', async () => {
  const fake = await fakeIssuer();
  try {
    const open = async url => {
      const params = new URL(url).searchParams;
      const back = new URL(params.get('redirect_uri'));
      back.search = 'code=x&state=forged';
      assert.equal((await fetch(back)).status, 400);
      back.search = new URLSearchParams({ error: 'access_denied', state: params.get('state') }).toString();
      await fetch(back);
    };
    await assert.rejects(oauthLogin(() => undefined, { issuer: fake.issuer, open }), /denied/);
    assert.deepEqual(fake.seen.revoked, []);
  } finally {
    fake.close();
  }
});
