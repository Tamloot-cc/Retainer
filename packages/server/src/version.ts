import { readFileSync } from 'node:fs';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const contract = z.number().int().positive();

const metadataSchema = z.object({
  version: z.string(),
  extensionRuntimeContracts: z.array(contract).default([]),
  extensionRetainedContracts: z.record(digest, contract).default({}),
  extensionServerCompatibility: z
    .record(digest, z.array(z.string().regex(/^\d+\.\d+\.\d+$/)).min(1))
    .default({}),
});

export type ExtensionCompatibility = z.infer<typeof metadataSchema>;

export function parseExtensionCompatibility(metadata: unknown): ExtensionCompatibility {
  return metadataSchema.parse(metadata);
}

/**
 * Read from package.json, which sits one level above both `src` and `dist`,
 * including in the Docker image (`pnpm deploy` copies it next to `dist`).
 */
const packageMetadata = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
export const EXTENSION_COMPATIBILITY = parseExtensionCompatibility(packageMetadata);
export const VERSION = EXTENSION_COMPATIBILITY.version;

/** Operator-reviewed extra server versions for exact immutable release digests. */
export const EXTENSION_SERVER_COMPATIBILITY = EXTENSION_COMPATIBILITY.extensionServerCompatibility;
