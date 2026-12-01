import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Read from package.json, which sits one level above both `src` and `dist`,
 * including in the Docker image (`pnpm deploy` copies it next to `dist`).
 */
const packageMetadata = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
export const VERSION: string = packageMetadata.version;

/** Operator-reviewed extra server versions for exact immutable release digests. */
export const EXTENSION_SERVER_COMPATIBILITY = z
  .record(z.string().regex(/^[a-f0-9]{64}$/), z.array(z.string().regex(/^\d+\.\d+\.\d+$/)).min(1))
  .parse(packageMetadata.extensionServerCompatibility ?? {});
