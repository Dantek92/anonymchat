import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

/** Tor Browser listens on 9150, the standalone Tor service on 9050. */
export const TOR_SOCKS_PORTS = Object.freeze([9150, 9050]);
const TOR_HOST = '127.0.0.1';
const HANDSHAKE_TIMEOUT_MS = 60_000;

export class TorUnavailableError extends Error {
  constructor() {
    super('Tor non è attivo. Avvia Tor Browser o il servizio Tor e riprova.');
    this.name = 'TorUnavailableError';
    this.code = 'TOR_UNAVAILABLE';
  }
}

function socksError(reply) {
  // RFC 1928 reply codes. 4 (host unreachable) and 6 (TTL expired) are common while Tor builds circuits.
  const error = new Error(`Tor non ha raggiunto il server (codice SOCKS ${reply}).`);
  error.code = [4, 6].includes(reply) ? 'ETIMEDOUT' : 'ECONNRESET';
  return error;
}

/**
 * Opens a TCP stream through a SOCKS5 proxy. The hostname goes to the proxy unresolved, so DNS
 * lookups happen inside Tor and never leave this computer in clear text.
 */
export function socksConnect({ proxyPort, proxyHost = TOR_HOST, host, port, username, password }) {
  return new Promise((resolve, reject) => {
    const hostBytes = Buffer.from(host, 'ascii');
    const user = Buffer.from(username, 'ascii');
    const pass = Buffer.from(password, 'ascii');
    if (hostBytes.length < 1 || hostBytes.length > 255 || user.length < 1 || user.length > 255
      || pass.length < 1 || pass.length > 255 || !Number.isInteger(port) || port < 1 || port > 65_535) {
      reject(new TypeError('Parametri SOCKS non validi.'));
      return;
    }

    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let buffered = Buffer.alloc(0);
    let stage = 'method';
    let settled = false;

    const timer = setTimeout(() => {
      const error = new Error('Tor non ha risposto in tempo.');
      error.code = 'ETIMEDOUT';
      fail(error);
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref();

    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }

    function take(length) {
      if (buffered.length < length) return null;
      const chunk = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      return chunk;
    }

    function onData(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      try {
        for (;;) {
          if (stage === 'method') {
            const reply = take(2);
            if (!reply) return;
            if (reply[0] !== 5 || reply[1] !== 2) throw socksError(1);
            socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
            stage = 'auth';
          } else if (stage === 'auth') {
            const reply = take(2);
            if (!reply) return;
            if (reply[0] !== 1 || reply[1] !== 0) throw socksError(1);
            const portBytes = Buffer.alloc(2);
            portBytes.writeUInt16BE(port);
            socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostBytes.length]), hostBytes, portBytes]));
            stage = 'connect';
          } else if (stage === 'connect') {
            if (buffered.length < 5) return;
            if (buffered[0] !== 5) throw socksError(1);
            if (buffered[1] !== 0) throw socksError(buffered[1]);
            const addressType = buffered[3];
            const addressLength = addressType === 1 ? 4 : addressType === 4 ? 16
              : addressType === 3 ? 1 + buffered[4] : -1;
            if (addressLength < 0) throw socksError(1);
            if (!take(4 + addressLength + 2)) return;
            socket.off('data', onData);
            socket.off('error', fail);
            socket.off('close', onClose);
            settled = true;
            clearTimeout(timer);
            if (buffered.length) socket.unshift(buffered);
            resolve(socket);
            return;
          }
        }
      } catch (error) {
        fail(error);
      }
    }

    function onClose() {
      const error = new Error('Tor ha chiuso la connessione.');
      error.code = 'ECONNRESET';
      fail(error);
    }

    socket.on('data', onData);
    socket.once('error', fail);
    socket.once('close', onClose);
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 2])));
  });
}

let workingPort = null;

/**
 * Each chat gets its own random SOCKS credentials. Tor isolates streams by credentials
 * (IsolateSOCKSAuth), so two chats never share a circuit and cannot be linked by exit or relay.
 */
export class TorConnector {
  #username = randomBytes(16).toString('hex');
  #password = randomBytes(16).toString('hex');
  #ports;

  constructor({ ports = TOR_SOCKS_PORTS } = {}) {
    this.#ports = ports;
  }

  async connect(host, port) {
    const ordered = workingPort && this.#ports.includes(workingPort)
      ? [workingPort, ...this.#ports.filter((candidate) => candidate !== workingPort)]
      : this.#ports;
    for (const proxyPort of ordered) {
      try {
        const socket = await socksConnect({
          proxyPort, host, port, username: this.#username, password: this.#password,
        });
        workingPort = proxyPort;
        return socket;
      } catch (error) {
        // Only a missing proxy moves on to the next port. Other failures come from the Tor network.
        if (error.code !== 'ECONNREFUSED') throw error;
      }
    }
    throw new TorUnavailableError();
  }

  /** A createConnection hook for http(s).request that tunnels through Tor. */
  createConnection(url) {
    const secure = url.protocol === 'https:';
    const port = Number(url.port) || (secure ? 443 : 80);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return (_options, callback) => {
      this.connect(host, port).then((socket) => {
        if (!secure) {
          callback(null, socket);
          return;
        }
        const secured = tls.connect({
          socket,
          servername: net.isIP(host) ? undefined : host,
          minVersion: 'TLSv1.2',
          ALPNProtocols: ['http/1.1'],
        });
        callback(null, secured);
      }, (error) => callback(error));
      return undefined;
    };
  }
}
