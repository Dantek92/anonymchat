import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRelay } from '../../relay/server.js';
import {
  createInvitation,
  encodeInvitation,
  parseInvitation,
  normalizeEndpoint,
  decodeBase64url,
  InvitationExpiredError,
} from '../src/invitation.mjs';

test('QR invitations use the Android six-part format and preserve secret bytes', () => {
  const invitation = createInvitation('https://relay.example:8443/', 1_700_000_000_000);
  const value = encodeInvitation(invitation);
  assert.equal(invitation.endpoint, 'https://relay.example:8443');
  assert.equal(value.split(':').length, 6);
  assert.deepEqual(parseInvitation(value, invitation.issuedAt), invitation);
  assert.equal(decodeBase64url(invitation.room, 16).length, 16);
  assert.equal(decodeBase64url(invitation.guestToken, 32).length, 32);
  assert.equal(invitation.secret.length, 32);

  const fixed = {
    endpoint: 'https://relay.example',
    room: Buffer.alloc(16, 1).toString('base64url'),
    guestToken: Buffer.alloc(32, 2).toString('base64url'),
    secret: Buffer.alloc(32, 3),
    issuedAt: 1_700_000_000_000,
  };
  const kotlinFormat = `anonymchat-v2:aHR0cHM6Ly9yZWxheS5leGFtcGxl:${fixed.room}:${fixed.guestToken}:${fixed.issuedAt}:${fixed.secret.toString('base64url')}`;
  assert.equal(encodeInvitation(fixed), kotlinFormat);
  assert.deepEqual(parseInvitation(kotlinFormat, fixed.issuedAt), fixed);
});

test('rejects expired, altered and malformed QR payloads and unsafe endpoint forms', () => {
  const now = 1_700_000_000_000;
  const invitation = createInvitation('https://relay.example', now);
  const value = encodeInvitation(invitation);
  assert.throws(() => parseInvitation(value, now + 300_000), InvitationExpiredError);
  assert.doesNotThrow(() => parseInvitation(value, now + 299_999));
  assert.doesNotThrow(() => parseInvitation(value, now - 30_000));
  assert.throws(() => parseInvitation(value, now - 30_001), InvitationExpiredError);
  assert.throws(() => parseInvitation(`${value}:extra`, now));
  assert.throws(() => parseInvitation('a'.repeat(561), now));
  assert.throws(() => decodeBase64url(`${invitation.room}=`, 16));
  assert.throws(() => decodeBase64url('AB', 1));
  assert.throws(() => decodeBase64url('AA', 32));

  for (const endpoint of [
    'http://relay.example', 'https://user:pass@relay.example', 'https://@relay.example',
    'https://relay.example/path', 'https://relay.example/a/..', 'https://relay.example?',
    'https://relay.example#', 'https://relay.example:0', 'https://relay.example:65536',
    ' https://relay.example', 'https://relay.example\\path', 'https://%72elay.example',
  ]) assert.throws(() => normalizeEndpoint(endpoint));
  assert.equal(normalizeEndpoint('HTTPS://RELAY.EXAMPLE/'), 'https://relay.example');
  assert.equal(normalizeEndpoint('https://[::1]:8787'), 'https://[::1]:8787');
});

function certificateFixture(t) {
  const candidates = [process.env.OPENSSL_BINARY, 'openssl', 'C:/Program Files/Git/usr/bin/openssl.exe'].filter(Boolean);
  const executable = candidates.find((candidate) => spawnSync(candidate, ['version'], { windowsHide: true }).status === 0);
  if (!executable) {
    t.skip('OpenSSL is required to generate a local certificate for HTTPS integration tests.');
    return undefined;
  }

  const directory = mkdtempSync(join(tmpdir(), 'anonymchat-windows-relay-'));
  const keyPath = join(directory, 'key.pem');
  const certPath = join(directory, 'cert.pem');
  t.after(() => {
    for (const path of [keyPath, certPath]) {
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    rmdirSync(directory);
  });
  const result = spawnSync(executable, [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=localhost', '-days', '1',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', keyPath, '-out', certPath,
  ], { windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, 'Could not generate the local test certificate.');
  return { certPath, tls: { key: readFileSync(keyPath), cert: readFileSync(certPath) } };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `https://localhost:${server.address().port}`;
}

async function runClient(endpoint, certPath, body, trusted = true) {
  const script = `
    import assert from 'node:assert/strict';
    import { randomBytes } from 'node:crypto';
    import { RelayClient, RelayHttpError, RelayProtocolError } from ${JSON.stringify(new URL('../src/relay-client.mjs', import.meta.url).href)};
    import { createInvitation, encodeInvitation, parseInvitation } from ${JSON.stringify(new URL('../src/invitation.mjs', import.meta.url).href)};
    const endpoint = process.env.ANONYMCHAT_TEST_ENDPOINT;
    const token = () => randomBytes(32).toString('base64url');
    ${body}
  `;
  const env = { ...process.env, ANONYMCHAT_TEST_ENDPOINT: endpoint };
  if (trusted) env.NODE_EXTRA_CA_CERTS = certPath;
  else delete env.NODE_EXTRA_CA_CERTS;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
}

test('real HTTPS relay supports both roles, idempotent retries, cancellation and close', { timeout: 15_000 }, async (t) => {
  const fixture = certificateFixture(t);
  if (!fixture) return;
  const endpoint = await listen(t, createRelay({ tls: fixture.tls }));
  await runClient(endpoint, fixture.certPath, `
    const invitation = createInvitation(endpoint);
    const scanned = parseInvitation(encodeInvitation(invitation));
    const creator = new RelayClient(endpoint, invitation.room, token());
    const guest = new RelayClient(scanned.endpoint, scanned.room, scanned.guestToken);
    const stranger = new RelayClient(endpoint, scanned.room, token());
    await creator.create(invitation.guestToken);
    await creator.create(invitation.guestToken);
    await assert.rejects(stranger.poll(0), error => error instanceof RelayHttpError && error.status === 404);
    await guest.join();
    await guest.join();
    const id = randomBytes(16).toString('base64url');
    const payload = randomBytes(64);
    const pending = guest.poll(0);
    await creator.post(id, payload.toString('base64url'));
    await creator.post(id, payload.toString('base64url'));
    const incoming = await pending;
    assert.deepEqual(incoming, [{ sequence: 1, bytes: payload }]);
    const response = randomBytes(256);
    await guest.post(randomBytes(16).toString('base64url'), response.toString('base64url'));
    assert.deepEqual(await creator.poll(0), [{ sequence: 2, bytes: response }]);
    const maximumPayload = randomBytes(6144).toString('base64url');
    for (let index = 0; index < 63; index++) {
      await creator.post(randomBytes(16).toString('base64url'), maximumPayload);
    }
    const fullBatch = await guest.poll(0);
    assert.equal(fullBatch.length, 64);
    assert.equal(fullBatch.at(-1).sequence, 65);
    assert.ok(fullBatch.slice(1).every(packet => packet.bytes.toString('base64url') === maximumPayload));
    const controller = new AbortController();
    const waiting = creator.poll(2, controller.signal);
    controller.abort();
    await assert.rejects(waiting, error => error.name === 'AbortError');
    await guest.close();
    await assert.rejects(creator.poll(2), error => error instanceof RelayHttpError && error.status === 404);
  `);
});

test('preserves certificate validation and rejects redirects, oversized and invalid responses', { timeout: 15_000 }, async (t) => {
  const fixture = certificateFixture(t);
  if (!fixture) return;
  let responseBody = JSON.stringify({ ok: true });
  let responseStatus = 200;
  const endpoint = await listen(t, https.createServer(fixture.tls, (request, response) => {
    request.resume();
    response.writeHead(responseStatus, { 'Content-Type': 'application/json', Location: 'https://other.example' });
    response.end(responseBody);
  }));
  const client = `const client = new RelayClient(endpoint, randomBytes(16).toString('base64url'), token());`;

  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.join(), error => ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(error.code));
  `, false);
  await runClient(endpoint.replace('localhost', '127.0.0.1'), fixture.certPath, `${client}
    await assert.rejects(client.join(), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
  `);

  responseStatus = 302;
  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.join(), error => error instanceof RelayHttpError && error.status === 302);
  `);

  responseStatus = 200;
  responseBody = JSON.stringify({ ok: true, unexpected: true });
  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.join(), RelayProtocolError);
  `);

  responseBody = JSON.stringify({ messages: [{ seq: 2, payload: 'AA' }, { seq: 1, payload: 'AA' }] });
  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.poll(0), RelayProtocolError);
  `);

  responseBody = JSON.stringify({ messages: [{ seq: 1, payload: 'AB' }] });
  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.poll(0), RelayProtocolError);
  `);

  responseBody = ' '.repeat(600 * 1024 + 1);
  await runClient(endpoint, fixture.certPath, `${client}
    await assert.rejects(client.poll(0), RelayProtocolError);
  `);
});
