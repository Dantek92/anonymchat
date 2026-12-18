import { randomBytes } from 'node:crypto';

export const INVITATION_LIFETIME_MS = 300_000;
const CLOCK_SKEW_MS = 30_000;
const PREFIX = 'anonymchat-v2';
const ONION_HOST = /^[a-z2-7]{56}\.onion$/;

export class InvitationExpiredError extends Error {
  constructor() {
    super('L’invito è scaduto. Crea un nuovo codice QR.');
    this.name = 'InvitationExpiredError';
    this.code = 'INVITATION_EXPIRED';
  }
}

export function decodeBase64url(value, expectedBytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError('Formato Base64url non valido.');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (expectedBytes !== undefined && bytes.length !== expectedBytes)) {
    bytes.fill(0);
    throw new TypeError('Formato Base64url non valido.');
  }
  return bytes;
}

export function isOnionEndpoint(endpoint) {
  try {
    return ONION_HOST.test(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

export function normalizeEndpoint(value) {
  if (typeof value !== 'string' || value.length > 240 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new TypeError('Inserisci un indirizzo HTTPS valido.');
  }
  // Require a root URL before parsing, because URL normalizes paths such as /a/..
  const match = /^(https?):\/\/([^/?#]+)\/?$/i.exec(value);
  if (!match || /[@\\%]/.test(match[2])) throw new TypeError('Inserisci un indirizzo HTTPS valido.');
  const url = new URL(value);
  // Plain HTTP is accepted only for Tor onion services, whose addresses authenticate and encrypt the link.
  const onion = ONION_HOST.test(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && onion)) || !url.hostname
    || url.username || url.password || (url.port && Number(url.port) < 1)) {
    throw new TypeError('Inserisci un indirizzo HTTPS valido.');
  }
  return url.origin;
}

function validateTimestamp(value) {
  if (!Number.isSafeInteger(value)) throw new TypeError('Data dell’invito non valida.');
}

export function createInvitation(endpoint, now = Date.now()) {
  validateTimestamp(now);
  return {
    endpoint: normalizeEndpoint(endpoint),
    room: randomBytes(16).toString('base64url'),
    guestToken: randomBytes(32).toString('base64url'),
    secret: randomBytes(32),
    issuedAt: now,
  };
}

export function encodeInvitation(invitation) {
  const endpoint = normalizeEndpoint(invitation.endpoint);
  decodeBase64url(invitation.room, 16);
  decodeBase64url(invitation.guestToken, 32);
  validateTimestamp(invitation.issuedAt);
  if (!Buffer.isBuffer(invitation.secret) || invitation.secret.length !== 32) {
    throw new TypeError('Segreto dell’invito non valido.');
  }
  return [
    PREFIX,
    Buffer.from(endpoint, 'utf8').toString('base64url'),
    invitation.room,
    invitation.guestToken,
    String(invitation.issuedAt),
    invitation.secret.toString('base64url'),
  ].join(':');
}

export function parseInvitation(value, now = Date.now()) {
  validateTimestamp(now);
  if (typeof value !== 'string' || value.length > 560) throw new TypeError('Invito non valido.');
  const parts = value.split(':');
  if (parts.length !== 6 || parts[0] !== PREFIX || !/^-?\d+$/.test(parts[4])) {
    throw new TypeError('Invito non valido.');
  }
  const endpointBytes = decodeBase64url(parts[1]);
  const endpoint = normalizeEndpoint(new TextDecoder('utf-8', { fatal: true }).decode(endpointBytes));
  decodeBase64url(parts[2], 16);
  decodeBase64url(parts[3], 32);
  const issuedAt = Number(parts[4]);
  validateTimestamp(issuedAt);
  if (issuedAt <= now - INVITATION_LIFETIME_MS || issuedAt > now + CLOCK_SKEW_MS) {
    throw new InvitationExpiredError();
  }
  return {
    endpoint,
    room: parts[2],
    guestToken: parts[3],
    secret: decodeBase64url(parts[5], 32),
    issuedAt,
  };
}

const LINK_CODE = /^[A-Za-z0-9_-]{22}$/;

/** A shareable link: the relay picks the code, the secret rides in the #fragment and never reaches it. */
export function encodeLink(endpoint, code, secret) {
  if (typeof code !== 'string' || !LINK_CODE.test(code)) throw new TypeError('Link non valido.');
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new TypeError('Segreto dell’invito non valido.');
  return `${normalizeEndpoint(endpoint)}/j/${code}#${secret.toString('base64url')}`;
}

export function isInvitationLink(value) {
  return typeof value === 'string' && /^https?:\/\/[^/?#]+\/j\/[A-Za-z0-9_-]{22}#/i.test(value.trim());
}

export function parseLink(value) {
  if (typeof value !== 'string' || value.length > 400) throw new TypeError('Link non valido.');
  const match = /^(https?:\/\/[^/?#]+)\/j\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/i.exec(value.trim());
  if (!match) throw new TypeError('Link non valido.');
  return { endpoint: normalizeEndpoint(match[1]), code: match[2], secret: decodeBase64url(match[3], 32) };
}
