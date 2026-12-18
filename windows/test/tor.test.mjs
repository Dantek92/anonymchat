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

test('a server-generated link opens an end-to-end encrypted chat', async (t) => {
  const { ChatController } = await import('../src/chat-controller.mjs');
  const tor = await fakeTor(t, await relay(t));
  const options = (extra = {}) => ({ ...extra, torConnector: new TorConnector({ ports: [tor.port] }) });
  function peer() {
    const states = [];
    let notify = () => {};
    const controller = new ChatController((state) => { states.push(state); notify(); }, {
      relayFactory: (endpoint, room, token, extra) => new RelayClient(endpoint, room, token, options(extra)),
      resolveLink: (endpoint, code, extra) => RelayClient.resolveLink(endpoint, code, options(extra)),
    });
    const until = (predicate) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out: ${JSON.stringify(states.at(-1))}`)), 15_000);
      notify = () => {
        if (predicate(states.at(-1))) { clearTimeout(timer); notify = () => {}; resolve(states.at(-1)); }
      };
      notify();
    });
    t.after(() => controller.shutdown());
    return { controller, until, states };
  }

  const creator = peer();
  const guest = peer();
  creator.controller.create(ONION);
  const waiting = await creator.until((state) => state?.phase === 'waiting');
  assert.match(waiting.link, new RegExp(`^${ONION}/j/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$`));
  const fragment = waiting.link.split('#')[1];
  assert.ok(tor.seen.every((record) => !JSON.stringify(record).includes(fragment)));

  await guest.controller.join(waiting.link);
  await guest.until((state) => state?.phase === 'active');
  await creator.until((state) => state?.phase === 'active');
  await guest.controller.send('ciao dal link');
  const received = await creator.until((state) => state?.messages.length === 1);
  assert.equal(received.messages[0].text, 'ciao dal link');

  const late = peer();
  await late.controller.join(waiting.link);
  const refused = await late.until((state) => state?.phase === 'home' && state.status);
  assert.match(refused.status, /già stato usato|scaduto/);
});
