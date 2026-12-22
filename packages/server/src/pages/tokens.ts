import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const REF_BYTES = 16;
const ATTEMPT_BYTES = 16;
const MAC_BYTES = 32;
const HANDLE = /^[A-Za-z0-9_-]{86}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** An unguessable public capability: 256 random bits. */
export const newToken = () => randomBytes(32).toString('base64url');
export const isToken = (value: string) => TOKEN.test(value);
export const newSubmitRef = () => randomBytes(REF_BYTES).toString('base64url');

const mac = (key: string, body: Buffer) =>
  createHmac('sha256', Buffer.from(key, 'base64url')).update(body).digest();

/**
 * A submission handle for one render: the link's reference, a random attempt
 * and a MAC under the link's own key. It names neither the link's URL nor any
 * ID, and opening a page needs no write.
 */
export function mintHandle(ref: string, key: string): string {
  const body = Buffer.concat([Buffer.from(ref, 'base64url'), randomBytes(ATTEMPT_BYTES)]);
  return Buffer.concat([body, mac(key, body)]).toString('base64url');
}

export type Handle = { ref: string; attempt: string; body: Buffer; mac: Buffer };

/** Splits a handle; `verifyHandle` still has to check it against the link's key. */
export function parseHandle(raw: string): Handle | undefined {
  if (!HANDLE.test(raw)) return undefined;
  const bytes = Buffer.from(raw, 'base64url');
  // The last character has spare bits: only one spelling of a handle is valid.
  if (bytes.length !== REF_BYTES + ATTEMPT_BYTES + MAC_BYTES || bytes.toString('base64url') !== raw)
    return undefined;
  const body = bytes.subarray(0, REF_BYTES + ATTEMPT_BYTES);
  return {
    ref: body.subarray(0, REF_BYTES).toString('base64url'),
    attempt: body.subarray(REF_BYTES).toString('base64url'),
    body,
    mac: bytes.subarray(REF_BYTES + ATTEMPT_BYTES),
  };
}

export const verifyHandle = (handle: Handle, key: string) =>
  timingSafeEqual(mac(key, handle.body), handle.mac);
