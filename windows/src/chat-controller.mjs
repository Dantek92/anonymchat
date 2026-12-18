import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { SecureSession } from './crypto.mjs';
import { createInvitation, encodeInvitation, isOnionEndpoint, parseInvitation } from './invitation.mjs';
import { RelayClient, RelayHttpError } from './relay-client.mjs';

const homeState = (status = null) => ({
  phase: 'home', invite: null, messages: [], status, sending: false
});
const RECONNECTING = 'Connessione interrotta. Riconnessione…';

function retryable(error) {
  if (error instanceof RelayHttpError) return error.status === 429 || error.status >= 500;
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(error.code);
}

function messageFor(error) {
  if (error instanceof RelayHttpError) {
    if ([404, 410].includes(error.status)) return 'La chat è stata chiusa o l’invito è scaduto.';
    if (error.status === 429) return 'Il server ha raggiunto il limite della chat. Crea un nuovo invito.';
    return 'Il server ha rifiutato la richiesta. Verifica l’indirizzo e crea un nuovo invito.';
  }
  if (error.code?.includes('CERT') || error.code?.includes('TLS')) {
    return 'Verifica il certificato HTTPS del server.';
  }
  if (error.code === 'INVITATION_EXPIRED') return 'L’invito è scaduto. Crea un nuovo QR.';
  if (error.code === 'TOR_UNAVAILABLE') return 'Tor non è attivo. Avvia Tor Browser o il servizio Tor e riprova.';
  if (retryable(error)) return 'Connessione interrotta. Controlla la rete e crea un nuovo invito.';
  return 'Verifica della connessione cifrata fallita. La chat è stata chiusa.';
}

/** Owns a single memory-only conversation. The renderer receives UI state, never private keys. */
export class ChatController {
  #state = homeState();
  #current = null;
  #onState;
  #relayFactory;
  #cleanups = new Set();

  constructor(onState, { relayFactory = (...args) => new RelayClient(...args) } = {}) {
    this.#onState = onState;
    this.#relayFactory = relayFactory;
  }

  getState() {
    return structuredClone(this.#state);
  }

  create(endpoint, { tor = false } = {}) {
    if (this.#current) return;
    let invitation;
    try {
      invitation = createInvitation(endpoint.trim());
    } catch {
      this.#publish(homeState('Inserisci l’indirizzo HTTPS del server.'));
      return;
    }
    this.#start(invitation, 'creator', tor);
  }

  join(value, { tor = false } = {}) {
    if (this.#current) return;
    let invitation;
    try {
      invitation = parseInvitation(value.trim());
    } catch (error) {
      this.#publish(homeState(error.code === 'INVITATION_EXPIRED'
        ? messageFor(error) : 'Questo codice non è un invito AnonymChat valido.'));
      return;
    }
    this.#start(invitation, 'guest', tor);
  }

  #start(invitation, role, tor) {
    // An onion relay is reachable only through Tor, so the choice is made for the user.
    const viaTor = Boolean(tor) || isOnionEndpoint(invitation.endpoint);
    let crypto;
    const invite = role === 'creator' ? encodeInvitation(invitation) : null;
    try {
      crypto = new SecureSession(role, Buffer.from(invitation.room, 'base64url'), invitation.secret);
    } catch {
      this.#publish(homeState('Impossibile avviare la cifratura.'));
      return;
    } finally {
      invitation.secret.fill(0);
    }
    const token = role === 'creator' ? randomBytes(32).toString('base64url') : invitation.guestToken;
    const room = {
      relay: this.#relayFactory(invitation.endpoint, invitation.room, token, { tor: viaTor }),
      crypto,
      abort: new AbortController(),
      opened: false,
      startup: null,
      timer: null
    };
    this.#current = room;
    this.#publish({ ...homeState(viaTor ? 'Connessione tramite Tor…' : 'Connessione al server…'), phase: 'connecting' });
    room.timer = setTimeout(() => {
      if (this.#current === room && this.#state.phase !== 'active') {
        this.close('L’invito è scaduto. Crea un nuovo QR.');
      }
    }, Math.max(0, Math.min(300_000, invitation.issuedAt + 300_000 - Date.now())));
    room.startup = this.#open(room, invitation.guestToken, role);
    this.#run(room, invite, role).catch(() => {
      if (this.#current === room) this.close('La chat è stata interrotta. Crea un nuovo invito.');
    });
  }

  async #open(room, guestToken, role) {
    // Let creation settle before cleanup so a quick cancel cannot leave a new empty room behind.
    await this.#retry(() => role === 'creator' ? room.relay.create(guestToken) : room.relay.join());
    room.opened = true;
  }

  async #run(room, invite, role) {
    try {
      await room.startup;
      if (this.#current !== room) return;
      if (role === 'guest') await this.#post(room, room.crypto.startHandshake());
      if (this.#current !== room) return;
      this.#publish({ ...homeState(), phase: 'waiting', invite });
      await this.#receive(room);
    } catch (error) {
      if (this.#current === room) this.close(messageFor(error));
    }
  }

  async #receive(room) {
    let after = 0;
    let failures = 0;
    while (this.#current === room) {
      let packets;
      try {
        packets = await room.relay.poll(after, room.abort.signal);
      } catch (error) {
        if (this.#current !== room) return;
        if (!retryable(error) || ++failures >= 5) throw error;
        this.#publish({ ...this.#state, status: RECONNECTING });
        await sleep(700 * failures, undefined, { signal: room.abort.signal });
        continue;
      }
      if (this.#current !== room) return;
      failures = 0;
      if (this.#state.status === RECONNECTING) this.#publish({ ...this.#state, status: null });
      const incoming = [];
      for (const packet of packets) {
        if (room.crypto.isReady) {
          incoming.push({ text: room.crypto.decrypt(packet.bytes), outgoing: false });
        } else {
          const reply = room.crypto.receiveHandshake(packet.bytes);
          if (reply) await this.#post(room, reply);
          if (this.#current !== room) return;
          if (room.crypto.isReady) {
            clearTimeout(room.timer);
            this.#publish({ ...homeState(), phase: 'active' });
          }
        }
        after = packet.sequence;
      }
      if (incoming.length) this.#publish({ ...this.#state, messages: [...this.#state.messages, ...incoming] });
      if (!packets.length) await sleep(250, undefined, { signal: room.abort.signal });
    }
  }

  async send(text) {
    const room = this.#current;
    if (!room || this.#state.phase !== 'active' || this.#state.sending || !text.trim()) return;
    if (text.length > 1200 || Buffer.byteLength(text, 'utf8') > SecureSession.MAX_MESSAGE_BYTES) {
      this.#publish({ ...this.#state, status: 'Il messaggio è troppo lungo.' });
      return;
    }
    this.#publish({ ...this.#state, status: null, sending: true });
    try {
      await this.#post(room, room.crypto.encrypt(text));
      if (this.#current !== room) return;
      this.#publish({
        ...this.#state,
        status: null,
        messages: [...this.#state.messages, { text, outgoing: true }],
        sending: false
      });
    } catch (error) {
      if (this.#current === room) this.close(messageFor(error));
    }
  }

  async #post(room, bytes) {
    const id = randomBytes(16).toString('base64url');
    const payload = bytes.toString('base64url');
    await this.#retry(() => room.relay.post(id, payload, room.abort.signal), room.abort.signal);
  }

  async #retry(operation, signal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (signal?.aborted || attempt === 2 || !retryable(error)) throw error;
        await sleep(500 * (attempt + 1), undefined, { signal });
      }
    }
  }

  close(status = null) {
    const room = this.#current;
    this.#current = null;
    this.#publish(homeState(status));
    if (!room) return Promise.resolve();
    clearTimeout(room.timer);
    room.abort.abort();
    room.crypto.close();
    const cleanup = (async () => {
      await room.startup.catch(() => {});
      await room.relay.close().catch(() => {});
    })();
    this.#cleanups.add(cleanup);
    cleanup.finally(() => this.#cleanups.delete(cleanup));
    return cleanup;
  }

  async shutdown() {
    this.close();
    await Promise.allSettled(this.#cleanups);
  }

  #publish(state) {
    this.#state = state;
    this.#onState(this.getState());
  }
}
