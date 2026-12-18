const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const MAX_BODY_BYTES = 9_000;
const MAX_PAYLOAD_LENGTH = 8_192;
const URL_SAFE = /^[A-Za-z0-9_-]+$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{12,64}$/;
const ROOM_PATH = /^\/v1\/rooms\/([A-Za-z0-9_-]{22})(?:\/(join|messages|link))?$/;
const LINK_PATH = /^\/v1\/links\/([A-Za-z0-9_-]{22})$/;
const LINK_PAGE = /^\/j\/([A-Za-z0-9_-]{22})$/;
const LINK_HTML = `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Invito AnonymChat</title></head>
<body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5">
<h1>Invito AnonymChat</h1>
<p>Questo è un invito a una chat privata. Apri l’app AnonymChat, scegli <b>Apri un link</b> o <b>Incolla un invito</b> e incolla l’indirizzo completo di questa pagina.</p>
<p>L’invito funziona una sola volta e scade dopo pochi minuti. La chiave di cifratura si trova dopo il simbolo # e non viene mai inviata al server.</p>
</body></html>`;

class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function reply(response, status, body) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 413 ? { Connection: 'close' } : {}),
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    request.resume();
    throw new RequestError(415, 'json_required');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    request.resume();
    throw new RequestError(413, 'body_too_large');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, 'body_too_large');
    }
    chunks.push(chunk);
  }

  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Parse failures get the same response as other invalid JSON bodies.
  }
  throw new RequestError(400, 'invalid_json');
}

function isBase64url(value, maxLength, byteLength) {
  if (typeof value !== 'string' || value.length > maxLength || !URL_SAFE.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return (byteLength === undefined || bytes.length === byteLength) && bytes.toString('base64url') === value;
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function identify(request, room) {
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!isBase64url(token, 43, 32)) throw new RequestError(404, 'room_unavailable');

  const digest = hash(token);
  if (timingSafeEqual(digest, room.creatorHash)) return 'creator';
  if (timingSafeEqual(digest, room.guestHash)) return 'guest';
  throw new RequestError(404, 'room_unavailable');
}

function mailbox() {
  return { pending: [], sent: new Map(), poll: null };
}

function createRelay({
  tls,
  now = Date.now,
  invitationTtlMs = 10 * 60_000,
  chatTtlMs = 2 * 60 * 60_000,
  pollMs = 20_000,
  maxRooms = 64,
  maxPending = 64,
  maxSent = 2_048,
} = {}) {
  const rooms = new Map();
  const links = new Map();

  function finishPoll(inbox, status, body) {
    const poll = inbox.poll;
    if (poll) {
      inbox.poll = null;
      clearTimeout(poll.timer);
      reply(poll.response, status, body);
    }
  }

  function removeRoom(roomId, room) {
    rooms.delete(roomId);
    if (room.link) links.delete(room.link.code);
    for (const inbox of Object.values(room.inboxes)) {
      finishPoll(inbox, 404, { error: 'room_unavailable' });
    }
  }

  function currentRoom(roomId) {
    const room = rooms.get(roomId);
    if (room && room.expiresAt <= now()) {
      removeRoom(roomId, room);
      return undefined;
    }
    return room;
  }

  function sweepRooms() {
    for (const roomId of rooms.keys()) currentRoom(roomId);
  }

  async function createRoom(request, response) {
    const { room: roomId, creatorToken, guestToken } = await readJson(request);
    if (!isBase64url(roomId, 22, 16) || !isBase64url(creatorToken, 43, 32)
      || !isBase64url(guestToken, 43, 32) || creatorToken === guestToken) {
      throw new RequestError(400, 'invalid_room');
    }

    const creatorHash = hash(creatorToken);
    const guestHash = hash(guestToken);
    const existing = currentRoom(roomId);
    if (existing) {
      if (!timingSafeEqual(existing.creatorHash, creatorHash) || !timingSafeEqual(existing.guestHash, guestHash)) {
        throw new RequestError(409, 'room_conflict');
      }
      reply(response, 200, { ok: true });
      return;
    }

    if (rooms.size >= maxRooms) sweepRooms();
    if (rooms.size >= maxRooms) throw new RequestError(429, 'room_limit');
    rooms.set(roomId, {
      creatorHash,
      guestHash,
      joined: false,
      expiresAt: now() + invitationTtlMs,
      sequence: 0,
      link: null,
      inboxes: { creator: mailbox(), guest: mailbox() },
    });
    reply(response, 201, { ok: true });
  }

  async function joinRoom(request, response, roomId) {
    await readJson(request);
    const room = currentRoom(roomId);
    if (!room || identify(request, room) !== 'guest') throw new RequestError(404, 'room_unavailable');

    if (!room.joined) {
      room.joined = true;
      room.expiresAt = now() + chatTtlMs;
      // A link opens one chat only: once the guest is in, it stops resolving.
      if (room.link) links.delete(room.link.code);
      room.link = null;
    }
    reply(response, 200, { ok: true });
  }

  /**
   * The creator asks the relay for a short invitation link. The relay learns only what it already
   * knows (room and guest token). The encryption secret stays in the link fragment, which browsers
   * and apps never send to the server.
   */
  async function createLink(request, response, roomId) {
    const { guestToken, issuedAt } = await readJson(request);
    const room = currentRoom(roomId);
    if (!room || identify(request, room) !== 'creator') throw new RequestError(404, 'room_unavailable');
    if (room.joined) throw new RequestError(409, 'guest_already_joined');
    if (!isBase64url(guestToken, 43, 32) || !timingSafeEqual(hash(guestToken), room.guestHash)
      || !Number.isSafeInteger(issuedAt) || issuedAt < 0) {
      throw new RequestError(400, 'invalid_link');
    }
    if (!room.link) {
      const code = randomBytes(16).toString('base64url');
      room.link = { code, roomId, guestToken, issuedAt };
      links.set(code, room.link);
    }
    reply(response, 200, { link: room.link.code });
  }

  function resolveLink(response, code) {
    const link = links.get(code);
    const room = link && currentRoom(link.roomId);
    if (!room || room.joined || room.link !== link) throw new RequestError(404, 'link_unavailable');
    reply(response, 200, { room: link.roomId, guestToken: link.guestToken, issuedAt: link.issuedAt });
  }

  async function sendMessage(request, response, roomId) {
    const { id, payload } = await readJson(request);
    const room = currentRoom(roomId);
    if (!room) throw new RequestError(404, 'room_unavailable');
    const role = identify(request, room);
    if (!room.joined) throw new RequestError(409, 'guest_not_joined');
    if (typeof id !== 'string' || !MESSAGE_ID.test(id) || !isBase64url(payload, MAX_PAYLOAD_LENGTH)) {
      throw new RequestError(400, 'invalid_message');
    }

    const sender = room.inboxes[role];
    const recipient = room.inboxes[role === 'creator' ? 'guest' : 'creator'];
    const digest = hash(payload);
    const previous = sender.sent.get(id);
    if (previous) {
      if (!timingSafeEqual(digest, previous)) throw new RequestError(409, 'message_conflict');
      reply(response, 200, { ok: true });
      return;
    }

    if (sender.sent.size >= maxSent) throw new RequestError(429, 'message_limit');
    if (recipient.pending.length >= maxPending) throw new RequestError(429, 'mailbox_full');

    sender.sent.set(id, digest);
    recipient.pending.push({ seq: ++room.sequence, payload });
    finishPoll(recipient, 200, { messages: recipient.pending });
    reply(response, 200, { ok: true });
  }

  function receiveMessages(response, roomId, room, role, url) {
    const cursor = url.searchParams.get('after');
    const after = Number(cursor);
    if (cursor === null || !/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(after) || after > room.sequence) {
      throw new RequestError(400, 'invalid_cursor');
    }

    const inbox = room.inboxes[role];
    inbox.pending = inbox.pending.filter((message) => message.seq > after);
    finishPoll(inbox, 200, { messages: [] });
    if (inbox.pending.length) {
      reply(response, 200, { messages: inbox.pending });
      return;
    }

    const timer = setTimeout(() => {
      if (currentRoom(roomId)) finishPoll(inbox, 200, { messages: [] });
    }, Math.min(pollMs, Math.max(0, room.expiresAt - now())));
    inbox.poll = { response, timer };
    response.once('close', () => {
      if (inbox.poll?.response === response) {
        clearTimeout(timer);
        inbox.poll = null;
      }
    });
  }

  async function handle(request, response) {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/healthz') {
        reply(response, 200, { ok: true });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/rooms') {
        await createRoom(request, response);
        return;
      }
      const linkMatch = LINK_PATH.exec(url.pathname);
      if (request.method === 'GET' && linkMatch) {
        resolveLink(response, linkMatch[1]);
        return;
      }
      if (request.method === 'GET' && LINK_PAGE.test(url.pathname)) {
        if (!response.writableEnded) {
          response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(LINK_HTML);
        }
        return;
      }

      const match = ROOM_PATH.exec(url.pathname);
      if (match) {
        const [, roomId, action] = match;
        if (request.method === 'POST' && action === 'join') {
          await joinRoom(request, response, roomId);
          return;
        }
        if (request.method === 'POST' && action === 'messages') {
          await sendMessage(request, response, roomId);
          return;
        }
        if (request.method === 'POST' && action === 'link') {
          await createLink(request, response, roomId);
          return;
        }

        const room = currentRoom(roomId);
        if (room) {
          const role = identify(request, room);
          if (request.method === 'GET' && action === 'messages') {
            receiveMessages(response, roomId, room, role, url);
            return;
          }
          if (request.method === 'DELETE' && !action) {
            removeRoom(roomId, room);
            reply(response, 200, { ok: true });
            return;
          }
        }
        throw new RequestError(404, 'room_unavailable');
      }
      throw new RequestError(404, 'not_found');
    } catch (error) {
      if (error instanceof RequestError) {
        reply(response, error.status, { error: error.message });
        return;
      }
      reply(response, 400, { error: 'invalid_request' });
    }
  }

  const options = {
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    connectionsCheckingInterval: 5_000,
    maxHeaderSize: 4_096,
  };
  const server = tls
    ? https.createServer({ ...options, ...tls, minVersion: 'TLSv1.2' }, handle)
    : http.createServer(options, handle);
  server.maxConnections = 256;
  const sweep = setInterval(sweepRooms, 5_000);
  sweep.unref();
  server.once('close', () => clearInterval(sweep));
  return server;
}

function start() {
  const { RELAY_CERT, RELAY_KEY, RELAY_HOST, RELAY_PORT } = process.env;
  if (Boolean(RELAY_CERT) !== Boolean(RELAY_KEY)) throw new Error('Set both RELAY_CERT and RELAY_KEY.');
  const tls = RELAY_CERT ? { cert: readFileSync(RELAY_CERT), key: readFileSync(RELAY_KEY) } : undefined;
  const host = RELAY_HOST || '127.0.0.1';
  const port = Number(RELAY_PORT || 8787);
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('Plain HTTP requires a loopback host.');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid RELAY_PORT.');
  createRelay({ tls }).listen(port, host, () => {
    console.log(`AnonymChat relay listening on ${host}, port ${port} (${tls ? 'HTTPS' : 'loopback HTTP'})`);
  });
}

if (require.main === module) start();
module.exports = { createRelay };
