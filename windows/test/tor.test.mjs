import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { RelayClient } from '../src/relay-client.mjs';
import { TorConnector, TorUnavailableError } from '../src/tor.mjs';

const { createRelay } = createRequire(import.meta.url)('../../relay/server.js');
const ONION = `http://${'a'.repeat(56)}.onion`;
const token = () => randomBytes(32).toString('base64url');

/** A minimal SOCKS5 proxy that records what it was asked and forwards every stream to one target. */
async function fakeTor(t, targetPort) {
  const seen = [];
  const server = net.createServer((client) => {
    let buffered = Buffer.alloc(0);
    let stage = 'method';
    const record = {};
    client.on('data', function onData(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === 'method' && buffered.length >= 2 + buffered[1]) {
        record.methods = [...buffered.subarray(2, 2 + buffered[1])];
        buffered = buffered.subarray(2 + buffered[1]);
        client.write(Buffer.from([5, 2]));
        stage = 'auth';
      }
      if (stage === 'auth' && buffered.length >= 2) {
        const userLength = buffered[1];
        if (buffered.length < 3 + userLength) return;
        const passLength = buffered[2 + userLength];
        if (buffered.length < 3 + userLength + passLength) return;
        record.username = buffered.subarray(2, 2 + userLength).toString();
        buffered = buffered.subarray(3 + userLength + passLength);
        client.write(Buffer.from([1, 0]));
        stage = 'connect';
      }
      if (stage === 'connect' && buffered.length >= 5) {
        const length = buffered[4];
        if (buffered.length < 7 + length) return;
        record.addressType = buffered[3];
        record.host = buffered.subarray(5, 5 + length).toString();
        record.port = buffered.readUInt16BE(5 + length);
        const rest = buffered.subarray(7 + length);
        client.off('data', onData);
        seen.push(record);
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          client.pipe(upstream).pipe(client);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  return { port: server.address().port, seen };
}

async function relay(t) {
  const server = createRelay({ pollMs: 300 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return server.address().port;
}

test('onion relays need Tor and plain HTTP is refused without it', () => {
  const room = randomBytes(16).toString('base64url');
  assert.throws(() => new RelayClient(ONION, room, token()), /Tor/);
  assert.throws(() => new RelayClient('http://relay.example', room, token(), { tor: true }));
});

test('a chat runs end to end through SOCKS5 with remote DNS and isolated circuits', async (t) => {
  const tor = await fakeTor(t, await relay(t));
  const room = randomBytes(16).toString('base64url');
  const guestToken = token();
  const creator = new RelayClient(ONION, room, token(), {
    tor: true, torConnector: new TorConnector({ ports: [tor.port] }),
  });
  const guest = new RelayClient(ONION, room, guestToken, {
    tor: true, torConnector: new TorConnector({ ports: [tor.port] }),
  });
  await creator.create(guestToken);
  await guest.join();
  await guest.post('message-id-0001', Buffer.from('ciao').toString('base64url'));
  const [packet] = await creator.poll(0);
  assert.equal(packet.bytes.toString(), 'ciao');
  await creator.close();

  assert.ok(tor.seen.length >= 4);
  for (const record of tor.seen) {
    assert.deepEqual(record.methods, [2]);
    assert.equal(record.addressType, 3, 'the hostname must be resolved by Tor, not locally');
    assert.equal(record.host, `${'a'.repeat(56)}.onion`);
    assert.equal(record.port, 80);
  }
  const usernames = new Set(tor.seen.map((record) => record.username));
  assert.equal(usernames.size, 2, 'each chat participant uses its own Tor circuit credentials');
});

test('reports Tor as unavailable when no proxy listens', async () => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const connector = new TorConnector({ ports: [port] });
  await assert.rejects(connector.connect('example.org', 443), TorUnavailableError);
});
