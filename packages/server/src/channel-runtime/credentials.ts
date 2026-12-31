import { createHmac } from 'node:crypto';
import {
  CUSTOMER_ADMISSION_PREFIX,
  CUSTOMER_CONVERSATION_PREFIX,
  hashSecret,
  mintToken,
  parseToken,
  secretMatches,
} from '../agent-runtime/tokens.js';
import { AppError } from '../errors.js';

export const mintAdmission = (workspace: string, id: string) =>
  mintToken(CUSTOMER_ADMISSION_PREFIX, workspace, id);

/** A webhook retry returns the same still-unclaimed token without storing it in the database. */
export function phoneAdmission(workspace: string, id: string, callSid: string, key: string) {
  const secret = createHmac('sha256', key)
    .update(`retainer:twilio-admission:${workspace}:${id}:${callSid}`)
    .digest('base64url');
  return {
    token: `${CUSTOMER_ADMISSION_PREFIX}${workspace}.${id}.${secret}`,
    hash: hashSecret(secret),
  };
}

export const mintConversation = (workspace: string, id: string) =>
  mintToken(CUSTOMER_CONVERSATION_PREFIX, workspace, id);

export const readAdmission = (token: string, id: string) =>
  requireToken(CUSTOMER_ADMISSION_PREFIX, token, id);

export const readConversation = (token: string, id: string) =>
  requireToken(CUSTOMER_CONVERSATION_PREFIX, token, id);

function requireToken(
  prefix: typeof CUSTOMER_ADMISSION_PREFIX | typeof CUSTOMER_CONVERSATION_PREFIX,
  token: string,
  id: string,
) {
  const parsed = parseToken(prefix, token);
  if (!parsed || parsed.id !== id) throw customerUnauthorized();
  return parsed;
}

export function verifyCustomerSecret(hash: string | null, secret: string) {
  if (!hash || !secretMatches(hash, secret)) throw customerUnauthorized();
}

export const customerUnauthorized = () =>
  new AppError(401, 'customer_token_invalid', 'Customer runtime credential is invalid or expired');
