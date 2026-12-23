import { isUuid } from '../db/ids.js';
import { AppError } from '../errors.js';

/**
 * Companion and the CLI keep one login per installation and send its ID when
 * they sign in, so a new login replaces the one before it (accounts spec 4.7).
 */

/** The installation a first-party app signs in from, when it sends one. */
export type Device = { id: string; name: string | null };

/** A computer's name, as its owner's apps send it. */
export const validDeviceName = (name: string) => name.length <= 100 && !/\p{Cc}/u.test(name);

export function signInDevice(params: URLSearchParams): Device | null {
  const id = params.get('device_id');
  if (id === null) return null;
  const name = params.get('device_name')?.trim() || null;
  if (!isUuid(id) || (name !== null && !validDeviceName(name)))
    throw new AppError(400, 'invalid_request', 'The device ID or name is invalid.');
  return { id: id.toLowerCase(), name };
}
