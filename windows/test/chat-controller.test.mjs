import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { ChatController } from '../src/chat-controller.mjs';
import { createInvitation, encodeInvitation } from '../src/invitation.mjs';
import { RelayHttpError } from '../src/relay-client.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

/** Mirrors the relay's participant isolation, cursor acknowledgements and idempotent IDs. */
class MemoryRelay {
  rooms = new Map();
  postAttempts = [];
  events = [];
  factoryCalls = 0;
  createGate = null;
  failNextAcceptedPost = false;

  factory = (endpoint, roomId, token) => {
    this.factoryCalls++;
    const getRoom = () => {
      const room = this.rooms.get(roomId);
      if (!room || (token !== room.creatorToken && token !== room.guestToken)) throw new RelayHttpError(404);
      return room;
    };
    const roleFor = (room) => token === room.creatorToken ? 'creator' : 'guest';
    const inboxFor = (room, role) => room.inboxes[role];

    return {
      create: async (guestToken) => {
        this.events.push('create:start');
        if (this.createGate) await this.createGate.promise;
        const room = this.rooms.get(roomId);
        if (room) {
          assert.equal(room.creatorToken, token);
          assert.equal(room.guestToken, guestToken);
        } else {
          this.rooms.set(roomId, {
            creatorToken: token,
            guestToken,
            joined: false,
            sequence: 0,
            sent: { creator: new Map(), guest: new Map() },
            inboxes: { creator: { packets: [], poll: null }, guest: { packets: [], poll: null } },
          });
        }
        this.events.push('create:complete');
      },

      join: async () => {
        const room = getRoom();
        if (roleFor(room) !== 'guest') throw new RelayHttpError(404);
        room.joined = true;
      },

      post: async (id, payload, signal) => {
        signal?.throwIfAborted();
        const room = getRoom();
        const role = roleFor(room);
        if (!room.joined) throw new RelayHttpError(409);
        this.postAttempts.push({ role, id, payload });
        const previous = room.sent[role].get(id);
        if (previous !== undefined) {
          if (previous !== payload) throw new RelayHttpError(409);
          return;
        }
        room.sent[role].set(id, payload);
        const inbox = inboxFor(room, role === 'creator' ? 'guest' : 'creator');
        inbox.packets.push({ sequence: ++room.sequence, bytes: Buffer.from(payload, 'base64url') });
        inbox.poll?.resolve(inbox.packets.map((packet) => ({ ...packet, bytes: Buffer.from(packet.bytes) })));
        if (this.failNextAcceptedPost) {
          this.failNextAcceptedPost = false;
          const error = new Error('Connection lost after the relay accepted the packet.');
          error.code = 'ECONNRESET';
          throw error;
        }
      },

      poll: async (after, signal) => {
        signal?.throwIfAborted();
        const room = getRoom();
        const inbox = inboxFor(room, roleFor(room));
        assert.ok(Number.isSafeInteger(after) && after >= 0 && after <= room.sequence);
        inbox.packets = inbox.packets.filter((packet) => packet.sequence > after);
        if (inbox.packets.length) {
          return inbox.packets.map((packet) => ({ ...packet, bytes: Buffer.from(packet.bytes) }));
        }
        assert.equal(inbox.poll, null, 'A participant must have at most one outstanding poll.');
        return new Promise((resolve, reject) => {
          const complete = (operation, value) => {
            signal?.removeEventListener('abort', onAbort);
            inbox.poll = null;
            operation(value);
          };
          const onAbort = () => complete(reject, signal.reason);
          inbox.poll = {
            resolve: (packets) => complete(resolve, packets),
            reject: (error) => complete(reject, error),
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },

      close: async () => {
        this.events.push('close');
        const room = getRoom();
        this.rooms.delete(roomId);
        for (const inbox of Object.values(room.inboxes)) inbox.poll?.reject(new RelayHttpError(404));
      },
    };
  };
}

function observe(t, relay) {
  const states = [];
  const pending = new Set();
  const controller = new ChatController((state) => {
    states.push(state);
    for (const waiter of [...pending]) {
      if (waiter.predicate(state)) {
        clearTimeout(waiter.timer);
        pending.delete(waiter);
        waiter.resolve(state);
      }
    }
  }, { relayFactory: relay.factory });
  t.after(async () => {
    await controller.shutdown();
    for (const waiter of pending) clearTimeout(waiter.timer);
  });

  function waitFor(predicate) {
    const state = controller.getState();
    if (predicate(state)) return Promise.resolve(state);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timer = setTimeout(() => {
        pending.delete(waiter);
        reject(new Error(`Controller state did not match. Last phase was ${controller.getState().phase}.`));
      }, 3000);
      pending.add(waiter);
    });
  }
  return { controller, states, waitFor };
}

async function connectedPair(t, relay) {
  const creator = observe(t, relay);
  const guest = observe(t, relay);
  creator.controller.create('https://relay.example');
  assert.equal(creator.controller.getState().phase, 'connecting');
  const invitation = await creator.waitFor((state) => state.phase === 'waiting');
  guest.controller.join(invitation.invite);
  assert.equal(guest.controller.getState().phase, 'connecting');
  await Promise.all([
    creator.waitFor((state) => state.phase === 'active'),
    guest.waitFor((state) => state.phase === 'active'),
  ]);
  return { creator, guest };
}

test('two controllers authenticate through the relay and exchange decrypted text in both directions', async (t) => {
  const relay = new MemoryRelay();
  const { creator, guest } = await connectedPair(t, relay);
  const first = 'Messaggio privato 🔐';
  const second = 'Risposta riservata — ricevuto.';
  await creator.controller.send(first);
  await guest.waitFor((state) => state.messages.length === 1);
  await guest.controller.send(second);
  await creator.waitFor((state) => state.messages.length === 2);

  assert.deepEqual(creator.controller.getState().messages, [
    { text: first, outgoing: true }, { text: second, outgoing: false },
  ]);
  assert.deepEqual(guest.controller.getState().messages, [
    { text: first, outgoing: false }, { text: second, outgoing: true },
  ]);
  assert.equal(creator.controller.getState().sending, false);
  assert.equal(guest.controller.getState().sending, false);
  assert.equal(relay.postAttempts.length, 5, 'Handshake uses three packets followed by two text records.');
  assert.ok(relay.postAttempts.every(({ payload }) => !Buffer.from(payload, 'base64url').includes(Buffer.from(first))));
});

test('ambiguous POST failure retries the original encrypted packet once without duplicate messages', async (t) => {
  const relay = new MemoryRelay();
  const { creator, guest } = await connectedPair(t, relay);
  const before = relay.postAttempts.length;
  relay.failNextAcceptedPost = true;
  const text = 'Consegna confermata dopo il retry 🔒';
  await creator.controller.send(text);
  await guest.waitFor((state) => state.messages.length === 1);

  const attempts = relay.postAttempts.slice(before);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].id, attempts[1].id);
  assert.equal(attempts[0].payload, attempts[1].payload);
  assert.deepEqual(creator.controller.getState().messages, [{ text, outgoing: true }]);
  assert.deepEqual(guest.controller.getState().messages, [{ text, outgoing: false }]);
  assert.equal(creator.controller.getState().phase, 'active');
  assert.equal(guest.controller.getState().phase, 'active');
});

test('close waits for delayed room creation before deleting and ignores late startup UI updates', async (t) => {
  const relay = new MemoryRelay();
  relay.createGate = deferred();
  t.after(() => relay.createGate.resolve());
  const { controller, states } = observe(t, relay);
  controller.create('https://relay.example');
  assert.equal(controller.getState().phase, 'connecting');
  assert.deepEqual(relay.events, ['create:start']);

  let finished = false;
  const closing = controller.close().then(() => { finished = true; });
  const stateCountAfterClose = states.length;
  assert.equal(controller.getState().phase, 'home');
  await nextTurn();
  assert.equal(finished, false);
  assert.deepEqual(relay.events, ['create:start']);

  relay.createGate.resolve();
  await closing;
  await nextTurn();
  assert.deepEqual(relay.events, ['create:start', 'create:complete', 'close']);
  assert.equal(relay.rooms.size, 0);
  assert.equal(controller.getState().phase, 'home');
  assert.equal(states.length, stateCountAfterClose, 'Late startup must not republish a waiting or active screen.');
});

test('an expired QR is rejected locally before constructing a relay client', async (t) => {
  const relay = new MemoryRelay();
  const { controller } = observe(t, relay);
  const invitation = createInvitation('https://relay.example', Date.now() - 300_001);
  const qr = encodeInvitation(invitation);
  invitation.secret.fill(0);
  controller.join(qr);

  assert.equal(controller.getState().phase, 'home');
  assert.match(controller.getState().status, /scaduto/);
  assert.equal(relay.factoryCalls, 0);
  assert.equal(relay.rooms.size, 0);
});
