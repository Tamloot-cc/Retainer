import { randomUUID } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader, generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';
import { type NotesModelClaims, RunTokens } from './tokens.js';

it('bounds notes setup tokens and reserves recording tokens for the run key', async () => {
  const run = await generateKeyPair('EdDSA');
  const notesSetup = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: 'https://retainer.example.test',
    keyId: 'test',
    signingKey: run.privateKey,
    verificationKey: run.publicKey,
    notesSetupModelSigningKey: notesSetup.privateKey,
    notesSetupModelVerificationKey: notesSetup.publicKey,
  });
  const setup: NotesModelClaims = {
    kind: 'notes',
    workspaceId: randomUUID(),
    recordingId: null,
    attempt: 1,
    model: 'claude-sonnet-5-5',
    maxTokens: 2048,
  };
  const recording = { ...setup, recordingId: randomUUID(), maxTokens: 16000 };
  for (const [claims, lifetime] of [
    [setup, 60],
    [recording, 660],
  ] as const) {
    const token = await tokens.issueNotesModel(claims);
    const { exp, iat } = decodeJwt(token.slice('rt_model_'.length));
    expect(Number(exp) - Number(iat)).toBe(lifetime);
    expect(await tokens.verifyModel(token)).toEqual({ ...claims, expiresAt: exp });
  }

  const validSetup = (await tokens.issueNotesModel(setup)).slice('rt_model_'.length);
  const payload = decodeJwt(validSetup);
  for (const claims of [{ ...setup, maxTokens: 2049 }, recording]) {
    const invalid = await new SignJWT({ ...payload, model: claims })
      .setProtectedHeader({ ...decodeProtectedHeader(validSetup), alg: 'EdDSA' })
      .sign(notesSetup.privateKey);
    await expect(tokens.verifyModel(`rt_model_${invalid}`)).rejects.toMatchObject({
      status: 401,
    });
  }
});
