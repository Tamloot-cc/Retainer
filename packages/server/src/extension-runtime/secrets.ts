import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type Caller,
  canApproveDestructive,
  type InstallationBinding,
  type RunBinding,
} from '../caller.js';
import type { Sql } from '../db/client.js';
import { admitStaff } from '../db/platform-admin.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

const envelopeSchema = z.strictObject({
  keyVersion: z.string().min(1).max(100),
  iv: z.string(),
  tag: z.string(),
  ciphertext: z.string(),
});
export type SecretEnvelope = z.infer<typeof envelopeSchema>;
export type SecretIdentity = {
  connectionId?: string | null;
  workspaceId: string;
  installationId: string;
  registrationId: string;
  name: string;
};
const associated = (identity: SecretIdentity) =>
  Buffer.from(
    JSON.stringify([
      identity.workspaceId,
      identity.installationId,
      identity.registrationId,
      identity.name,
      ...(identity.connectionId ? [identity.connectionId] : []),
    ]),
  );

/** Encryption keys are injected from outside Postgres, with old versions retained for rotation. */
export class SecretCipher {
  private readonly keys: Map<string, Buffer>;
  constructor(
    readonly currentVersion: string,
    keys: ReadonlyMap<string, Uint8Array>,
  ) {
    this.keys = new Map([...keys].map(([version, key]) => [version, Buffer.from(key)]));
    if (
      !this.keys.has(currentVersion) ||
      [...this.keys.values()].some((key) => key.byteLength !== 32)
    )
      throw new Error('extension encryption keys must contain exactly 32 bytes');
  }
  encrypt(value: string, identity: SecretIdentity): SecretEnvelope {
    if (!value || Buffer.byteLength(value) > 65536)
      throw new AppError(422, 'invalid_secret', 'secret must contain 1–65536 bytes');
    const key = this.keys.get(this.currentVersion);
    if (!key) throw new Error('current encryption key is unavailable');
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(associated(identity));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return {
      keyVersion: this.currentVersion,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }
  decrypt(value: unknown, identity: SecretIdentity): string {
    try {
      const envelope = envelopeSchema.parse(value),
        key = this.keys.get(envelope.keyVersion);
      if (!key) throw new Error('key unavailable');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAAD(associated(identity));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new AppError(
        503,
        'connection_required',
        'stored secret cannot be decrypted with the configured keys',
      );
    }
  }
}

export type PendingSecret = {
  id: string;
  draft_installation_id: string;
  connection_id?: string | null;
  owner_id?: string | null;
  registration_id: string;
  name: string;
};
/** A separate pool/role can read ciphertext. The ordinary API pool has no SELECT privilege. */
export class SecretBroker {
  constructor(
    private readonly sql: Sql,
    private readonly cipher: SecretCipher,
  ) {}
  async stage(
    caller: Caller,
    input: {
      registrationId: string;
      installationId?: string;
      connectionId?: string;
      name: string;
      value: string;
    },
  ) {
    if (
      input.connectionId
        ? caller.actor.type !== 'user' || !!caller.run || !!caller.installation || !!caller.staff
        : !canApproveDestructive(caller.actor, caller.scopes)
    )
      throw new AppError(403, 'forbidden', 'only a human admin can provide connection secrets');
    const installationId = input.installationId ?? randomUUID();
    const envelope = this.cipher.encrypt(input.value, {
      workspaceId: caller.workspaceId,
      installationId,
      registrationId: input.registrationId,
      connectionId: input.connectionId,
      name: input.name,
    });
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      const [row] = await tx<
        { id: string; expiresAt: Date }[]
      >`insert into extension_pending_secrets
        (workspace_id,draft_installation_id,registration_id,connection_id,owner_id,name,envelope,created_by)
        values(${caller.workspaceId},${installationId},${input.registrationId},${input.connectionId ?? null},${input.connectionId ? caller.actor.id : null},${input.name},${tx.json(envelope)},${tx.json(caller.actor)})
        returning id,expires_at as "expiresAt"`;
      if (!row) throw new Error('pending secret insert returned no row');
      return {
        pendingSecretId: row.id,
        installationId,
        ...(input.connectionId ? { connectionId: input.connectionId } : {}),
        expiresAt: row.expiresAt.toISOString(),
      };
    });
  }
  /** Trusted operator/internal read. Runtime routes must use readRuntime for broker-local admission. */
  async read(identity: SecretIdentity) {
    return inWorkspace(this.sql, identity.workspaceId, async (tx) => {
      const [row] = await tx<
        { envelope: unknown; revision: number }[]
      >`select envelope,revision from extension_secrets
        where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid and name=${identity.name} and (delete_after is null or delete_after>clock_timestamp())`;
      if (!row)
        throw new AppError(
          409,
          'connection_required',
          'requested connection secret is unavailable',
        );
      return { value: this.cipher.decrypt(row.envelope, identity), revision: row.revision };
    });
  }
  private async admit(tx: Tx, identity: SecretIdentity, run: RunBinding, writing: boolean) {
    if (
      run.installationId !== identity.installationId ||
      run.registrationId !== identity.registrationId ||
      (run.connectionId ?? null) !== (identity.connectionId ?? null)
    )
      throw new AppError(403, 'forbidden', 'secret belongs to another installation');
    // The job row names the secrets its function declared; others are refused here too.
    const [admission] = await tx<{ admitted: boolean }[]>`select retainer_admit_secret_run(
      ${run.registrationId}::uuid,${run.installationId}::uuid,${run.generation},${run.jobId}::uuid,
      ${run.owner},${run.fence}::bigint,${run.releaseDigest},${run.functionId}::uuid,${identity.name},${writing},${run.connectionId ?? null}::uuid,${run.connectionGeneration ?? null}::integer) as admitted`;
    if (!admission?.admitted)
      throw new AppError(409, 'installation_disabled', 'secret run is no longer admitted');
  }
  /** Admission and decryption share this broker transaction, independent of API connection liveness. */
  async readRuntime(identity: SecretIdentity, run: RunBinding) {
    return inWorkspace(this.sql, identity.workspaceId, async (tx) => {
      await this.admit(tx, identity, run, false);
      // Target-review material remains staged: ordinary runs never read it.
      const [pending] = await tx<{ envelope: unknown; revision: number }[]>`
        select envelope,1 as revision from extension_pending_secrets
        where id=retainer_configure_secret_reference(${run.jobId}::uuid,${identity.name})
        and draft_installation_id=${identity.installationId} and name=${identity.name}
        and consumed_at is null and expires_at>clock_timestamp()`;
      const [stored] = await tx<
        { envelope: unknown; revision: number }[]
      >`select envelope,revision from extension_secrets
        where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid
        and name=${identity.name} and (delete_after is null or delete_after>clock_timestamp())`;
      const row = pending ?? stored;
      if (!row)
        throw new AppError(
          409,
          'connection_required',
          'requested connection secret is unavailable',
        );
      return { value: this.cipher.decrypt(row.envelope, identity), revision: row.revision };
    });
  }
  /** Generated provider material only; the API checks its pinned manifest declaration first. */
  async writeRuntime(
    identity: SecretIdentity,
    run: RunBinding,
    expectedRevision: number | null,
    value: string,
  ) {
    return this.write(identity, expectedRevision, value, (tx) =>
      this.admit(tx, identity, run, true),
    );
  }
  /**
   * A standalone app's own credential writing its installation's generated
   * secret (spec 8). The API checked that `releaseDigest` declares the name
   * as a generated installation secret; admission here holds that release.
   */
  async writeInstallation(
    identity: SecretIdentity,
    binding: InstallationBinding,
    releaseDigest: string,
    expectedRevision: number | null,
    value: string,
  ) {
    return this.write(identity, expectedRevision, value, async (tx) => {
      if (
        binding.installationId !== identity.installationId ||
        binding.registrationId !== identity.registrationId ||
        identity.connectionId
      )
        throw new AppError(403, 'forbidden', 'secret belongs to another installation');
      const [admission] = await tx<
        { admitted: boolean }[]
      >`select retainer_admit_secret_installation(
        ${binding.registrationId}::uuid,${binding.installationId}::uuid,${binding.grantGeneration},
        ${binding.credentialId}::uuid,${binding.kind},${releaseDigest}) as admitted`;
      if (!admission?.admitted)
        throw new AppError(
          401,
          'unauthorized',
          'installation credential was revoked or no longer has access',
        );
    });
  }
  /**
   * Compare-and-set on the secret's revision. A conflict carries the current
   * revision (null when there is none), never the value, so the writer can
   * write again.
   */
  private async write(
    identity: SecretIdentity,
    expectedRevision: number | null,
    value: string,
    admit: (tx: Tx) => Promise<void>,
  ) {
    const envelope = this.cipher.encrypt(value, identity);
    return inWorkspace(this.sql, identity.workspaceId, async (tx) => {
      await admit(tx);
      const [row] =
        expectedRevision === null
          ? await tx<
              { revision: number }[]
            >`insert into extension_secrets(workspace_id,installation_id,connection_id,name,envelope)
            values(${identity.workspaceId},${identity.installationId},${identity.connectionId ?? null},${identity.name},${tx.json(envelope)})
            on conflict(workspace_id,installation_id,connection_id,name) do update set envelope=excluded.envelope,revision=extension_secrets.revision+1,delete_after=null
            where extension_secrets.delete_after is not null returning revision`
          : await tx<
              { revision: number }[]
            >`update extension_secrets set envelope=${tx.json(envelope)},revision=revision+1,delete_after=null
            where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid and name=${identity.name} and revision=${expectedRevision} returning revision`;
      if (!row) {
        const [current] = await tx<{ revision: number }[]>`select revision from extension_secrets
          where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid
          and name=${identity.name} and delete_after is null`;
        throw new AppError(409, 'revision_conflict', 'secret revision changed', {
          revision: current?.revision ?? null,
        });
      }
      return { revision: row.revision };
    });
  }
  /** Public ingress gets exactly one admitted candidate's signing secret, with no CRM authority. */
  async readWebhook(
    workspace: string,
    bindingId: string,
    generation: number,
    releaseDigest: string,
    timeoutMs?: number,
  ) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      if (timeoutMs !== undefined)
        await tx`select set_config('statement_timeout', ${String(timeoutMs)}, true)`;
      const [admitted] = await tx<
        { installation_id: string; registration_id: string; secret_name: string }[]
      >`select * from retainer_admit_webhook(${bindingId}::uuid,${generation},${releaseDigest})`;
      if (!admitted)
        throw new AppError(409, 'installation_disabled', 'webhook candidate is no longer admitted');
      const identity: SecretIdentity = {
        workspaceId: workspace,
        installationId: admitted.installation_id,
        registrationId: admitted.registration_id,
        name: admitted.secret_name,
      };
      const [row] = await tx<
        { envelope: unknown; revision: number }[]
      >`select envelope,revision from extension_secrets
        where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid and name=${identity.name} and delete_after is null`;
      if (!row)
        throw new AppError(503, 'connection_required', 'webhook signing secret is not available');
      return { value: this.cipher.decrypt(row.envelope, identity), revision: row.revision };
    });
  }
  async rotate(identity: SecretIdentity, expectedRevision: number) {
    return inWorkspace(this.sql, identity.workspaceId, async (tx) => {
      const [row] = await tx<
        { envelope: unknown; revision: number }[]
      >`select envelope,revision from extension_secrets
        where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid and name=${identity.name} and delete_after is null for update`;
      if (!row || row.revision !== expectedRevision)
        throw new AppError(409, 'revision_conflict', 'secret revision changed');
      const value = this.cipher.decrypt(row.envelope, identity),
        envelope = this.cipher.encrypt(value, identity);
      const [updated] = await tx<
        { revision: number }[]
      >`update extension_secrets set envelope=${tx.json(envelope)},revision=revision+1
        where installation_id=${identity.installationId} and connection_id is not distinct from ${identity.connectionId ?? null}::uuid and name=${identity.name} returning revision`;
      return updated;
    });
  }
  async collectExpired(workspace: string) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      await tx`delete from extension_pending_secrets where expires_at<=clock_timestamp() or consumed_at<clock_timestamp()-interval '1 hour'`;
      await tx`delete from extension_secrets where delete_after<=clock_timestamp()`;
    });
  }
}

/** No ciphertext crosses this function; the API sees only bounded pending-reference metadata. */
export async function pendingSecrets(tx: Tx, refs: string[]): Promise<PendingSecret[]> {
  if (!refs.length) return [];
  return tx<PendingSecret[]>`select * from retainer_extension_pending_secrets(${refs}::uuid[])`;
}
