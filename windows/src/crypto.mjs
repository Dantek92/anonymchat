import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  timingSafeEqual,
} from 'node:crypto';

const EMPTY = Buffer.alloc(0);
const TAG_BYTES = 16;
const PUBLIC_KEY_BYTES = 32;
const MAX_RECORDS = 2 ** 24;
const PROTOCOL = Buffer.from('Noise_NNpsk0_25519_AESGCM_SHA256', 'ascii');
const ROOM_CONTEXT = Buffer.from('AnonymChat/room/v2', 'ascii');
// Every message is padded to one fixed size, so the relay cannot infer its length.
const LENGTH_BYTES = 2;
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');

/** A room-scoped session. Deliver each direction's packets once, in order. */
export class SecureSession {
  static MAX_MESSAGE_BYTES = 4096;
  static FRAME_BYTES = LENGTH_BYTES + SecureSession.MAX_MESSAGE_BYTES;
  static PACKET_BYTES = SecureSession.FRAME_BYTES + TAG_BYTES;

  #role;
  #stage;
  #handshake;
  #guestEphemeral = null;
  #sender = null;
  #receiver = null;

  constructor(role, roomId, psk) {
    requireSecure(role === 'creator' || role === 'guest', 'Invalid session role');
    requireSecure(Buffer.isBuffer(roomId) && roomId.length === 16, 'Invalid room');
    requireSecure(Buffer.isBuffer(psk) && psk.length === 32, 'Invalid invitation secret');
    this.#role = role;
    this.#stage = role === 'guest' ? 'guest-start' : 'hello';
    this.#handshake = new NoiseHandshake(Buffer.concat([ROOM_CONTEXT, roomId]), psk);
  }

  get isReady() {
    return this.#stage === 'ready';
  }

  startHandshake() {
    requireSecure(this.#stage === 'guest-start', 'Unexpected handshake start');
    return this.#authenticate(() => {
      const ephemeral = generateKeyPairSync('x25519');
      this.#guestEphemeral = ephemeral.privateKey;
      const hello = Buffer.concat([
        this.#handshake.writeEphemeral(ephemeral.publicKey),
        this.#handshake.writePayload(EMPTY),
      ]);
      this.#stage = 'response';
      return hello;
    });
  }

  receiveHandshake(packet) {
    return this.#authenticate(() => {
      requireSecure(Buffer.isBuffer(packet), 'Invalid handshake packet');
      switch (this.#stage) {
        case 'hello': {
          const [peer, tag] = splitHandshakePacket(packet);
          this.#handshake.mixEphemeral(peer);
          this.#handshake.readPayload(tag);
          const ephemeral = generateKeyPairSync('x25519');
          const publicKey = this.#handshake.writeEphemeral(ephemeral.publicKey);
          this.#handshake.mixDh(ephemeral.privateKey, peer);
          const response = Buffer.concat([publicKey, this.#handshake.writePayload(EMPTY)]);
          this.#establishTransport();
          this.#stage = 'confirmation';
          return response;
        }
        case 'response': {
          const [peer, tag] = splitHandshakePacket(packet);
          this.#handshake.mixEphemeral(peer);
          this.#handshake.mixDh(this.#guestEphemeral, peer);
          this.#handshake.readPayload(tag);
          this.#establishTransport();
          // The creator accepts application messages after this record authenticates.
          const confirmation = this.#sender.encrypt(EMPTY);
          this.#stage = 'ready';
          return confirmation;
        }
        case 'confirmation':
          requireSecure(packet.length === TAG_BYTES, 'Invalid key confirmation');
          this.#receiver.decrypt(packet);
          this.#stage = 'ready';
          return null;
        default:
          throw new Error('Unexpected handshake packet');
      }
    });
  }

  encrypt(text) {
    requireSecure(this.isReady, 'Session is unavailable');
    requireSecure(
      typeof text === 'string' && text.length > 0 && text.length <= SecureSession.MAX_MESSAGE_BYTES,
      'Message size is out of bounds',
    );
    // Buffer.from replaces malformed surrogate pairs. Reject those inputs like the Android encoder.
    const plaintext = Buffer.from(text, 'utf8');
    try {
      requireSecure(plaintext.toString('utf8') === text, 'Invalid message encoding');
      requireSecure(plaintext.length <= SecureSession.MAX_MESSAGE_BYTES, 'Message size is out of bounds');
      const frame = Buffer.alloc(SecureSession.FRAME_BYTES);
      try {
        frame.writeUInt16BE(plaintext.length, 0);
        plaintext.copy(frame, LENGTH_BYTES);
        return this.#authenticate(() => this.#sender.encrypt(frame));
      } finally {
        frame.fill(0);
      }
    } finally {
      plaintext.fill(0);
    }
  }

  decrypt(packet) {
    requireSecure(this.isReady, 'Session is unavailable');
    return this.#authenticate(() => {
      requireSecure(
        Buffer.isBuffer(packet) && packet.length === SecureSession.PACKET_BYTES,
        'Invalid message size',
      );
      const frame = this.#receiver.decrypt(packet);
      try {
        const length = frame.readUInt16BE(0);
        requireSecure(length > 0 && length <= SecureSession.MAX_MESSAGE_BYTES, 'Invalid message length');
        const end = LENGTH_BYTES + length;
        // Padding is authenticated by GCM; reject non-zero filler to keep a single canonical encoding.
        for (let index = end; index < frame.length; index++) requireSecure(frame[index] === 0, 'Invalid padding');
        const plaintext = frame.subarray(LENGTH_BYTES, end);
        const text = plaintext.toString('utf8');
        requireSecure(Buffer.from(text, 'utf8').equals(plaintext), 'Invalid message encoding');
        return text;
      } finally {
        frame.fill(0);
      }
    });
  }

  close() {
    this.#handshake?.close();
    this.#handshake = null;
    this.#guestEphemeral = null;
    this.#sender?.close();
    this.#receiver?.close();
    this.#sender = null;
    this.#receiver = null;
    this.#stage = 'closed';
  }

  #establishTransport() {
    const [guestToCreator, creatorToGuest] = this.#handshake.split();
    this.#sender = this.#role === 'guest' ? guestToCreator : creatorToGuest;
    this.#receiver = this.#role === 'guest' ? creatorToGuest : guestToCreator;
    this.#handshake.close();
    this.#handshake = null;
    this.#guestEphemeral = null;
  }

  #authenticate(operation) {
    try {
      return operation();
    } catch {
      this.close();
      // Keep provider diagnostics and key material out of the application error path.
      throw new Error('Secure session authentication failed');
    }
  }
}

/** Noise revision 34, sections 5, 9 and 12, specialized to NNpsk0. */
class NoiseHandshake {
  #transcriptHash = Buffer.from(PROTOCOL);
  #chainingKey = Buffer.from(PROTOCOL);
  #cipher = null;

  constructor(prologue, psk) {
    this.#mixHash(prologue);
    const [nextChain, hashMaterial, key] = hkdf(this.#chainingKey, psk, 3);
    this.#replaceKeys(nextChain, key);
    this.#mixHash(hashMaterial);
    hashMaterial.fill(0);
  }

  writeEphemeral(publicKey) {
    const encoded = publicKey.export({ type: 'spki', format: 'der' });
    requireSecure(
      encoded.length === X25519_SPKI.length + PUBLIC_KEY_BYTES &&
        encoded.subarray(0, X25519_SPKI.length).equals(X25519_SPKI),
      'Invalid X25519 public key',
    );
    const raw = encoded.subarray(X25519_SPKI.length);
    this.mixEphemeral(raw);
    return raw;
  }

  mixEphemeral(rawPublicKey) {
    this.#mixHash(rawPublicKey);
    // PSK patterns mix every ephemeral public key into the encryption key too.
    this.#mixKey(rawPublicKey);
  }

  mixDh(privateKey, rawPublicKey) {
    const publicKey = createPublicKey({
      key: Buffer.concat([X25519_SPKI, rawPublicKey]),
      type: 'spki',
      format: 'der',
    });
    const secret = diffieHellman({ privateKey, publicKey });
    try {
      requireSecure(!timingSafeEqual(secret, Buffer.alloc(PUBLIC_KEY_BYTES)), 'Invalid shared secret');
      this.#mixKey(secret);
    } finally {
      secret.fill(0);
    }
  }

  writePayload(plaintext) {
    const ciphertext = this.#cipher.encrypt(plaintext, this.#transcriptHash);
    this.#mixHash(ciphertext);
    return ciphertext;
  }

  readPayload(ciphertext) {
    const plaintext = this.#cipher.decrypt(ciphertext, this.#transcriptHash);
    this.#mixHash(ciphertext);
    return plaintext;
  }

  split() {
    const [initiatorKey, responderKey] = hkdf(this.#chainingKey, EMPTY, 2);
    return [new NoiseCipher(initiatorKey), new NoiseCipher(responderKey)];
  }

  close() {
    this.#cipher?.close();
    this.#cipher = null;
    this.#chainingKey.fill(0);
    this.#transcriptHash.fill(0);
  }

  #mixKey(input) {
    const [nextChain, key] = hkdf(this.#chainingKey, input, 2);
    this.#replaceKeys(nextChain, key);
  }

  #mixHash(input) {
    this.#transcriptHash = createHash('sha256').update(this.#transcriptHash).update(input).digest();
  }

  #replaceKeys(nextChain, key) {
    this.#chainingKey.fill(0);
    this.#chainingKey = nextChain;
    this.#cipher?.close();
    this.#cipher = new NoiseCipher(key);
  }
}

class NoiseCipher {
  #key;
  #counter = 0;

  constructor(key) {
    this.#key = key;
  }

  encrypt(plaintext, aad = EMPTY) {
    const nonce = this.#nonce();
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_BYTES });
    if (aad.length > 0) cipher.setAAD(aad);
    const result = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this.#counter++;
    return result;
  }

  decrypt(ciphertext, aad = EMPTY) {
    requireSecure(ciphertext.length >= TAG_BYTES, 'Invalid encrypted record');
    const nonce = this.#nonce();
    const cipher = createDecipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    if (aad.length > 0) cipher.setAAD(aad);
    const plaintext = cipher.update(ciphertext.subarray(0, -TAG_BYTES));
    try {
      const result = Buffer.concat([plaintext, cipher.final()]);
      this.#counter++;
      return result;
    } finally {
      // GCM update output becomes usable only after final authenticates the tag.
      plaintext.fill(0);
    }
  }

  close() {
    this.#key.fill(0);
    this.#counter = MAX_RECORDS;
  }

  #nonce() {
    requireSecure(this.#counter < MAX_RECORDS, 'Session record limit reached');
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(BigInt(this.#counter), 4);
    return nonce;
  }
}

function hkdf(chainingKey, input, outputs) {
  const secret = createHmac('sha256', chainingKey).update(input).digest();
  const keys = [];
  try {
    let previous = EMPTY;
    for (let index = 1; index <= outputs; index++) {
      previous = createHmac('sha256', secret).update(previous).update(Buffer.from([index])).digest();
      keys.push(previous);
    }
    return keys;
  } finally {
    secret.fill(0);
  }
}

function splitHandshakePacket(packet) {
  requireSecure(packet.length === PUBLIC_KEY_BYTES + TAG_BYTES, 'Invalid handshake packet size');
  return [packet.subarray(0, PUBLIC_KEY_BYTES), packet.subarray(PUBLIC_KEY_BYTES)];
}

function requireSecure(condition, message) {
  if (!condition) throw new Error(message);
}
