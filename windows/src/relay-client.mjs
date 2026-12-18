import http from 'node:http';
import https from 'node:https';
import { decodeBase64url, isOnionEndpoint, normalizeEndpoint } from './invitation.mjs';
import { TorConnector } from './tor.mjs';

const MAX_PAYLOAD_LENGTH = 8192;
const MAX_POLL_BYTES = 600 * 1024;

export class RelayHttpError extends Error {
  constructor(status) {
    super(`Il relay ha risposto con stato HTTP ${status}.`);
    this.name = 'RelayHttpError';
    this.status = status;
  }
}

export class RelayProtocolError extends Error {
  constructor() {
    super('Risposta del relay non valida.');
    this.name = 'RelayProtocolError';
  }
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function request(method, url, body, signal, poll = false) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json', 'Accept-Encoding': 'identity' };
    if (url.token) headers.Authorization = `Bearer ${url.token}`;
    if (bytes) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = bytes.length;
    }

    let response;
    let completed = false;
    let timer;
    const target = new URL(url.address);
    const options = { method, headers, signal, maxHeaderSize: 4096, minVersion: 'TLSv1.2' };
    // Through Tor the relay sees a Tor exit or an onion circuit, never this computer's IP address.
    if (url.tor) options.createConnection = url.tor.createConnection(target);
    else if (target.protocol !== 'https:') throw new TypeError('Connessione non cifrata rifiutata.');
    const outgoing = (target.protocol === 'https:' ? https : http).request(target, options);

    function finish(error, value) {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      if (error) {
        outgoing.destroy();
        response?.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    }

    outgoing.once('error', (error) => finish(error));
    outgoing.once('response', (incoming) => {
      response = incoming;
      incoming.once('error', (error) => finish(error));
      incoming.once('aborted', () => {
        const error = new Error('Risposta del relay interrotta.');
        error.code = 'ECONNRESET';
        finish(error);
      });

      const status = incoming.statusCode;
      if (status !== 200 && !(method === 'POST' && url.create && status === 201)) {
        finish(new RelayHttpError(status));
        return;
      }
      const contentType = incoming.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      const limit = poll ? MAX_POLL_BYTES : 4096;
      if (contentType !== 'application/json' || incoming.headers['content-encoding']
        || Number(incoming.headers['content-length']) > limit) {
        finish(new RelayProtocolError());
        return;
      }

      const chunks = [];
      let received = 0;
      incoming.on('data', (chunk) => {
        received += chunk.length;
        if (received > limit) {
          finish(new RelayProtocolError());
          return;
        }
        chunks.push(chunk);
      });
      incoming.once('end', () => {
        if (completed) return;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          finish(undefined, JSON.parse(text));
        } catch {
          finish(new RelayProtocolError());
        }
      });
    });

    timer = setTimeout(() => {
      const error = new Error('Il relay non ha risposto in tempo.');
      error.name = 'TimeoutError';
      error.code = 'ETIMEDOUT';
      finish(error);
    }, url.tor ? 60_000 : poll ? 30_000 : 8000);
    timer.unref();
    outgoing.end(bytes);
  });
}

export class RelayClient {
  #roomsUrl;
  #roomUrl;
  #room;
  #token;
  #tor;

  constructor(endpoint, room, token, { tor = false, torConnector } = {}) {
    decodeBase64url(room, 16);
    decodeBase64url(token, 32);
    const origin = normalizeEndpoint(endpoint);
    if (isOnionEndpoint(origin) && !tor) throw new TypeError('Gli indirizzi .onion richiedono Tor.');
    this.#roomsUrl = `${origin}/v1/rooms`;
    this.#roomUrl = `${this.#roomsUrl}/${room}`;
    this.#room = room;
    this.#token = token;
    this.#tor = tor ? (torConnector ?? new TorConnector()) : null;
  }

  async create(guestToken, signal) {
    decodeBase64url(guestToken, 32);
    if (guestToken === this.#token) throw new TypeError('Credenziali della stanza non valide.');
    await this.#mutate('POST', {
      address: this.#roomsUrl,
      create: true,
      tor: this.#tor,
    }, { room: this.#room, creatorToken: this.#token, guestToken }, signal);
  }

  /** Asks the relay for a one-shot link code. Old relays without links answer 404. */
  async createLink(guestToken, issuedAt, signal) {
    decodeBase64url(guestToken, 32);
    if (!Number.isSafeInteger(issuedAt)) throw new TypeError('Data dell’invito non valida.');
    const result = await request('POST', this.#address('/link'), { guestToken, issuedAt }, signal);
    if (!hasExactKeys(result, ['link']) || typeof result.link !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(result.link)) {
      throw new RelayProtocolError();
    }
    return result.link;
  }

  /** Turns a link code back into the room and guest token. */
  static async resolveLink(endpoint, code, { tor = false, torConnector, signal } = {}) {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code)) throw new TypeError('Link non valido.');
    const origin = normalizeEndpoint(endpoint);
    if (isOnionEndpoint(origin) && !tor) throw new TypeError('Gli indirizzi .onion richiedono Tor.');
    const result = await request('GET', {
      address: `${origin}/v1/links/${code}`,
      tor: tor ? (torConnector ?? new TorConnector()) : null,
    }, undefined, signal);
    if (!hasExactKeys(result, ['room', 'guestToken', 'issuedAt']) || !Number.isSafeInteger(result.issuedAt)) {
      throw new RelayProtocolError();
    }
    try {
      decodeBase64url(result.room, 16);
      decodeBase64url(result.guestToken, 32);
    } catch {
      throw new RelayProtocolError();
    }
    return { room: result.room, guestToken: result.guestToken, issuedAt: result.issuedAt };
  }

  async join(signal) {
    await this.#mutate('POST', this.#address('/join'), {}, signal);
  }

  async post(id, payload, signal) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{12,64}$/.test(id)
      || typeof payload !== 'string' || payload.length > MAX_PAYLOAD_LENGTH) {
      throw new TypeError('Pacchetto non valido.');
    }
    decodeBase64url(payload);
    await this.#mutate('POST', this.#address('/messages'), { id, payload }, signal);
  }

  async poll(after, signal) {
    if (!Number.isSafeInteger(after) || after < 0) throw new TypeError('Cursore non valido.');
    const result = await request('GET', this.#address(`/messages?after=${after}`), undefined, signal, true);
    if (!hasExactKeys(result, ['messages']) || !Array.isArray(result.messages) || result.messages.length > 64) {
      throw new RelayProtocolError();
    }
    let previous = after;
    return result.messages.map((message) => {
      if (!hasExactKeys(message, ['seq', 'payload']) || !Number.isSafeInteger(message.seq)
        || message.seq <= previous || typeof message.payload !== 'string'
        || message.payload.length > MAX_PAYLOAD_LENGTH) {
        throw new RelayProtocolError();
      }
      let bytes;
      try {
        bytes = decodeBase64url(message.payload);
      } catch {
        throw new RelayProtocolError();
      }
      previous = message.seq;
      return { sequence: message.seq, bytes };
    });
  }

  async close(signal) {
    await this.#mutate('DELETE', this.#address(''), undefined, signal);
  }

  #address(path) {
    return { address: `${this.#roomUrl}${path}`, token: this.#token, tor: this.#tor };
  }

  async #mutate(method, url, body, signal) {
    const result = await request(method, url, body, signal);
    if (!hasExactKeys(result, ['ok']) || result.ok !== true) throw new RelayProtocolError();
  }
}
