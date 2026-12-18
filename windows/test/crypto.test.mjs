import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { SecureSession } from '../src/crypto.mjs';

const ROOM = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const SECRET = Buffer.from('1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30', 'hex');

function withPeers(operation, { guestRoom = ROOM, guestSecret = SECRET, connected = false } = {}) {
  const creator = new SecureSession('creator', ROOM, SECRET);
  const guest = new SecureSession('guest', guestRoom, guestSecret);
  try {
    if (connected) {
      const response = creator.receiveHandshake(guest.startHandshake());
      creator.receiveHandshake(guest.receiveHandshake(response));
    }
    operation(creator, guest);
  } finally {
    creator.close();
    guest.close();
  }
}

function tamper(packet) {
  const changed = Buffer.from(packet);
  changed[changed.length - 1] ^= 1;
  return changed;
}

test('requires the final key confirmation and supports both directions', () => {
  withPeers((creator, guest) => {
    const hello = guest.startHandshake();
    assert.equal(hello.length, 48);
    const response = creator.receiveHandshake(hello);
    assert.equal(response.length, 48);
    assert.equal(creator.isReady, false);
    assert.equal(guest.isReady, false);
    assert.throws(() => creator.encrypt('Attendi'));
    const confirmation = guest.receiveHandshake(response);
    assert.equal(confirmation.length, 16);
    assert.equal(guest.isReady, true);
    assert.equal(creator.isReady, false);
    assert.equal(creator.receiveHandshake(confirmation), null);
    assert.equal(creator.isReady, true);
    const text = 'È una chat privata 🔒';
    const packet = guest.encrypt(text);
    assert.equal(packet.includes(Buffer.from(text)), false);
    assert.equal(creator.decrypt(packet), text);
    assert.equal(guest.decrypt(creator.encrypt('Ciao!')), 'Ciao!');
    assert.equal(creator.decrypt(guest.encrypt(text)), text);
  });
});

test('copies invitation material and rejects mismatching secrets or rooms', () => {
  const room = Buffer.from(ROOM);
  const secret = Buffer.from(SECRET);
  const guest = new SecureSession('guest', room, secret);
  room.fill(0);
  secret.fill(0);
  const creator = new SecureSession('creator', ROOM, SECRET);
  try {
    creator.receiveHandshake(guest.receiveHandshake(creator.receiveHandshake(guest.startHandshake())));
    assert.equal(creator.decrypt(guest.encrypt('Ciao')), 'Ciao');
  } finally {
    creator.close();
    guest.close();
  }
  for (const options of [{ guestSecret: Buffer.alloc(32, 99) }, { guestRoom: Buffer.alloc(16, 99) }]) {
    withPeers((badCreator, badGuest) => {
      const hello = badGuest.startHandshake();
      assert.throws(() => badCreator.receiveHandshake(hello));
      assert.equal(badCreator.isReady, false);
      assert.throws(() => badCreator.receiveHandshake(hello));
    }, options);
  }
});

test('tampered handshake packets and confirmations fail permanently', () => {
  withPeers((creator, guest) => {
    assert.throws(() => creator.receiveHandshake(tamper(guest.startHandshake())));
    assert.throws(() => creator.startHandshake());
  });
  withPeers((creator, guest) => {
    const response = creator.receiveHandshake(guest.startHandshake());
    assert.throws(() => guest.receiveHandshake(tamper(response)));
    assert.equal(guest.isReady, false);
    assert.throws(() => guest.receiveHandshake(response));
  });
  withPeers((creator, guest) => {
    const response = creator.receiveHandshake(guest.startHandshake());
    const confirmation = guest.receiveHandshake(response);
    assert.throws(() => creator.receiveHandshake(tamper(confirmation)));
    assert.equal(creator.isReady, false);
    assert.throws(() => creator.receiveHandshake(confirmation));
  });
});

test('rejects tampering, replay, reflection and record reordering', () => {
  withPeers((creator, guest) => {
    assert.throws(() => creator.decrypt(tamper(guest.encrypt('Ciao'))));
    assert.equal(creator.isReady, false);
  }, { connected: true });
  withPeers((creator, guest) => {
    const packet = guest.encrypt('Ciao');
    assert.equal(creator.decrypt(packet), 'Ciao');
    assert.throws(() => creator.decrypt(packet));
    assert.equal(creator.isReady, false);
  }, { connected: true });
  withPeers((creator) => {
    assert.throws(() => creator.decrypt(creator.encrypt('Ciao')));
  }, { connected: true });
  withPeers((creator, guest) => {
    guest.encrypt('Primo');
    assert.throws(() => creator.decrypt(guest.encrypt('Secondo')));
  }, { connected: true });
});

test('enforces UTF-8 limits and rejects invalid Unicode without consuming a nonce', () => {
  withPeers((creator, guest) => {
    const text = 'é'.repeat(SecureSession.MAX_MESSAGE_BYTES / 2);
    assert.throws(() => guest.encrypt(text + 'a'));
    assert.throws(() => guest.encrypt(''));
    assert.throws(() => guest.encrypt('\ud800'));
    assert.equal(creator.decrypt(guest.encrypt(text)), text);
    assert.equal(creator.decrypt(guest.encrypt('\ufeffinizio')), '\ufeffinizio');
    guest.close();
    assert.equal(guest.isReady, false);
    assert.throws(() => guest.encrypt('Ciao'));
    guest.close();
  }, { connected: true });
});

test('rejects malformed input and unexpected handshake stages', () => {
  assert.throws(() => new SecureSession('invalid', ROOM, SECRET));
  assert.throws(() => new SecureSession('guest', Buffer.alloc(15), SECRET));
  assert.throws(() => new SecureSession('guest', ROOM, Buffer.alloc(31)));
  withPeers((creator, guest) => {
    assert.throws(() => creator.receiveHandshake(Buffer.alloc(47)));
    assert.throws(() => guest.receiveHandshake(Buffer.alloc(48)));
  });
  withPeers((creator) => {
    assert.throws(() => creator.decrypt(Buffer.alloc(16)));
    assert.equal(creator.isReady, false);
  }, { connected: true });
});

test('matches the independent Cacophony NNpsk0 reference vector', async () => {
  // Expose internal protocol machinery only in an isolated test module, keeping the app API small.
  const source = await readFile(new URL('../src/crypto.mjs', import.meta.url), 'utf8');
  const { NoiseHandshake } = await import(`data:text/javascript;base64,${Buffer.from(
    source + '\nexport { NoiseHandshake };',
  ).toString('base64')}`);
  // https://github.com/haskell-cryptography/cacophony/blob/master/vectors/cacophony.txt
  const prologue = Buffer.from('4a6f686e2047616c74', 'hex');
  const psk = Buffer.from('54686973206973206d7920417573747269616e20706572737065637469766521', 'hex');
  const initiatorKey = createPrivateKey({
    key: Buffer.from('302e020100300506032b656e04220420893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a', 'hex'),
    type: 'pkcs8',
    format: 'der',
  });
  const responderKey = createPrivateKey({
    key: Buffer.from('302e020100300506032b656e04220420bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b', 'hex'),
    type: 'pkcs8',
    format: 'der',
  });
  const initiator = new NoiseHandshake(prologue, psk);
  const responder = new NoiseHandshake(prologue, psk);
  const transports = [];
  try {
    const firstPayload = Buffer.from('4c756477696720766f6e204d69736573', 'hex');
    const initiatorPublic = initiator.writeEphemeral(createPublicKey(initiatorKey));
    assert.equal(initiatorPublic.toString('hex'), 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944');
    const first = initiator.writePayload(firstPayload);
    assert.equal(first.toString('hex'), '7c37a89fc17813788d30df2d59501d6066f5f8aecc3406bbd9829f2d24a531b1');
    responder.mixEphemeral(initiatorPublic);
    assert.deepEqual(responder.readPayload(first), firstPayload);

    const secondPayload = Buffer.from('4d757272617920526f746862617264', 'hex');
    const responderPublic = responder.writeEphemeral(createPublicKey(responderKey));
    responder.mixDh(responderKey, initiatorPublic);
    const second = responder.writePayload(secondPayload);
    assert.equal(second.toString('hex'), '2f29d79368ef9de4e1ae7a362fb05bf0ad668e026bf5714554497b3a720461');
    initiator.mixEphemeral(responderPublic);
    initiator.mixDh(initiatorKey, responderPublic);
    assert.deepEqual(initiator.readPayload(second), secondPayload);

    const [guestWrite, guestRead] = initiator.split();
    const [creatorRead, creatorWrite] = responder.split();
    transports.push(guestWrite, guestRead, creatorRead, creatorWrite);
    const vectors = [
      [guestWrite, creatorRead, '462e20412e20486179656b', '7c01e898a6201f36aecee532e29cd0b7f8ffa29d3366ad0dce39a6'],
      [creatorWrite, guestRead, '4361726c204d656e676572', 'a9ff535aace3db6a1da1a7fb00fe2de2622bb373abad9fb42c00e0'],
      [guestWrite, creatorRead, '4a65616e2d426170746973746520536179', '6cfc49a3e65472edc2d0152abe5ce950170a8a47c959f30bd48b5f0aacf29adbfd'],
    ];
    for (const [sender, receiver, payload, expected] of vectors) {
      const packet = sender.encrypt(Buffer.from(payload, 'hex'));
      assert.equal(packet.toString('hex'), expected);
      assert.equal(receiver.decrypt(packet).toString('hex'), payload);
    }
  } finally {
    initiator.close();
    responder.close();
    transports.forEach((transport) => transport.close());
  }
});

test('pads every message to one fixed size so the relay cannot infer its length', () => {
  withPeers((creator, guest) => {
    const sizes = new Set(['a', 'ciao, come stai?', 'x'.repeat(SecureSession.MAX_MESSAGE_BYTES)]
      .map((text) => {
        const packet = creator.encrypt(text);
        assert.equal(guest.decrypt(packet), text);
        return packet.length;
      }));
    assert.deepEqual([...sizes], [SecureSession.PACKET_BYTES]);
    assert.equal(SecureSession.PACKET_BYTES, 2 + 4096 + 16);
    assert.ok(Buffer.alloc(SecureSession.PACKET_BYTES).toString('base64url').length <= 8192);
  }, { connected: true });
});

test('rejects records whose size differs from the padded frame', () => {
  withPeers((creator, guest) => {
    const packet = creator.encrypt('ciao');
    assert.throws(() => guest.decrypt(packet.subarray(0, packet.length - 1)));
  }, { connected: true });
});
