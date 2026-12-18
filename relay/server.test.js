const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const { createRelay } = require('./server');

function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

function newRoom() {
  return { room: randomToken(16), creatorToken: randomToken(), guestToken: randomToken() };
}

function newMessage() {
  return { id: randomToken(16), payload: randomToken(64) };
}

async function startRelay(t, options = {}) {
  const server = createRelay({ pollMs: 25, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    return once(server, 'close');
  });

  const base = `http://127.0.0.1:${server.address().port}/v1/rooms`;
  async function call(method, path, token, body) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  }

  return { server, call };
}

test('authenticates the guest, keeps roles separate and delivers messages in sequence', async (t) => {
  const { call } = await startRelay(t);
  const invitation = newRoom();
  const { room, creatorToken, guestToken } = invitation;
  const path = `/${room}/messages`;
  const first = newMessage();
  const second = newMessage();
  const third = newMessage();

  assert.equal((await call('POST', '', undefined, invitation)).status, 201);
  assert.equal((await call('POST', '', undefined, invitation)).status, 200);
  assert.equal((await call('POST', '', undefined, { ...invitation, guestToken: randomToken() })).status, 409);
  assert.equal((await call('POST', path, creatorToken, first)).status, 409);
  assert.equal((await call('POST', `/${room}/join`, creatorToken, {})).status, 404);
  assert.equal((await call('GET', `${path}?after=0`, randomToken())).status, 404);
  assert.equal((await call('POST', `/${room}/join`, guestToken, {})).status, 200);
  assert.equal((await call('POST', `/${room}/join`, guestToken, {})).status, 200);

  assert.equal((await call('POST', path, creatorToken, first)).status, 200);
  assert.equal((await call('POST', path, guestToken, second)).status, 200);
  assert.equal((await call('POST', path, creatorToken, third)).status, 200);
  assert.deepEqual((await call('GET', `${path}?after=0`, creatorToken)).body, {
    messages: [{ seq: 2, payload: second.payload }],
  });
  assert.deepEqual((await call('GET', `${path}?after=0`, guestToken)).body, {
    messages: [{ seq: 1, payload: first.payload }, { seq: 3, payload: third.payload }],
  });
  assert.deepEqual((await call('GET', `${path}?after=1`, guestToken)).body, {
    messages: [{ seq: 3, payload: third.payload }],
  });
  assert.deepEqual((await call('GET', `${path}?after=3`, guestToken)).body, { messages: [] });
});

test('delivers a packet to an open poll and releases polls when a participant closes the chat', async (t) => {
  const { server, call } = await startRelay(t, { pollMs: 2_000 });
  const invitation = newRoom();
  const { room, creatorToken, guestToken } = invitation;
  const path = `/${room}/messages`;
  const message = newMessage();
  await call('POST', '', undefined, invitation);
  await call('POST', `/${room}/join`, guestToken, {});

  let receivedPoll = once(server, 'request');
  const pending = call('GET', `${path}?after=0`, creatorToken);
  await receivedPoll;
  await call('POST', path, guestToken, message);
  assert.deepEqual(await pending, { status: 200, body: { messages: [{ seq: 1, payload: message.payload }] } });

  receivedPoll = once(server, 'request');
  const nextPoll = call('GET', `${path}?after=1`, creatorToken);
  await receivedPoll;
  assert.equal((await call('DELETE', `/${room}`, guestToken)).status, 200);
  assert.deepEqual(await nextPoll, { status: 404, body: { error: 'room_unavailable' } });
  assert.equal((await call('POST', path, guestToken, newMessage())).status, 404);
});

test('preserves retry idempotency after delivery and rejects a full mailbox without losing packets', async (t) => {
  const { call } = await startRelay(t, { maxPending: 1, maxSent: 2 });
  const invitation = newRoom();
  const { room, creatorToken, guestToken } = invitation;
  const path = `/${room}/messages`;
  const first = newMessage();
  const second = newMessage();
  await call('POST', '', undefined, invitation);
  await call('POST', `/${room}/join`, guestToken, {});

  assert.equal((await call('POST', path, creatorToken, first)).status, 200);
  assert.equal((await call('POST', path, creatorToken, first)).status, 200);
  assert.equal((await call('POST', path, creatorToken, { ...first, payload: randomToken() })).status, 409);
  assert.deepEqual(await call('POST', path, creatorToken, second), {
    status: 429, body: { error: 'mailbox_full' },
  });
  assert.deepEqual((await call('GET', `${path}?after=0`, guestToken)).body, {
    messages: [{ seq: 1, payload: first.payload }],
  });
  await call('GET', `${path}?after=1`, guestToken);
  assert.equal((await call('POST', path, creatorToken, first)).status, 200);
  assert.equal((await call('POST', path, creatorToken, second)).status, 200);
  assert.deepEqual((await call('GET', `${path}?after=1`, guestToken)).body, {
    messages: [{ seq: 2, payload: second.payload }],
  });
  assert.deepEqual(await call('POST', path, creatorToken, newMessage()), {
    status: 429, body: { error: 'message_limit' },
  });
});

test('expires unclaimed invites and joined rooms, and validates request limits', async (t) => {
  let time = 0;
  const { call } = await startRelay(t, { now: () => time, invitationTtlMs: 20, chatTtlMs: 100, maxRooms: 1 });
  const first = newRoom();
  const second = newRoom();
  assert.equal((await call('POST', '', undefined, { ...first, guestToken: first.creatorToken })).status, 400);
  assert.equal((await call('POST', '', undefined, first)).status, 201);
  assert.equal((await call('POST', '', undefined, second)).status, 429);
  time = 20;
  assert.equal((await call('POST', `/${first.room}/join`, first.guestToken, {})).status, 404);
  assert.equal((await call('POST', '', undefined, second)).status, 201);
  time = 35;
  assert.equal((await call('POST', `/${second.room}/join`, second.guestToken, {})).status, 200);

  const path = `/${second.room}/messages`;
  assert.equal((await call('POST', path, second.creatorToken, { ...newMessage(), payload: 'A' })).status, 400);
  assert.equal((await call('POST', path, second.creatorToken, { ...newMessage(), payload: 'A'.repeat(9_001) })).status, 413);
  assert.equal((await call('GET', `${path}?after=99`, second.creatorToken)).status, 400);
  time = 110;
  assert.equal((await call('POST', `/${second.room}/join`, second.guestToken, {})).status, 200);
  time = 135;
  assert.equal((await call('POST', path, second.creatorToken, newMessage())).status, 404);
});

test('generates one-shot invitation links that never carry the encryption secret', async (t) => {
  const { server, call } = await startRelay(t);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const invitation = newRoom();
  const { room, creatorToken, guestToken } = invitation;
  const issuedAt = 1_700_000_000_000;
  assert.equal((await call('POST', '', undefined, invitation)).status, 201);

  assert.equal((await call('POST', `/${room}/link`, guestToken, { guestToken, issuedAt })).status, 404);
  assert.equal((await call('POST', `/${room}/link`, creatorToken, { guestToken: randomToken(), issuedAt })).status, 400);
  const created = await call('POST', `/${room}/link`, creatorToken, { guestToken, issuedAt });
  assert.equal(created.status, 200);
  assert.match(created.body.link, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(await call('POST', `/${room}/link`, creatorToken, { guestToken, issuedAt }), created);

  const resolved = await fetch(`${origin}/v1/links/${created.body.link}`);
  assert.deepEqual(await resolved.json(), { room, guestToken, issuedAt });
  const page = await fetch(`${origin}/j/${created.body.link}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /AnonymChat/);

  assert.equal((await fetch(`${origin}/v1/links/${randomToken(16)}`)).status, 404);
  assert.equal((await call('POST', `/${room}/join`, guestToken, {})).status, 200);
  assert.equal((await fetch(`${origin}/v1/links/${created.body.link}`)).status, 404, 'a used link stops working');
  assert.equal((await call('POST', `/${room}/link`, creatorToken, { guestToken, issuedAt })).status, 409);
});
