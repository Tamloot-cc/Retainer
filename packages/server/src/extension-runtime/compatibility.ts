import { type ExtensionManifest, supportsServer } from '@retainer/extension';
import type { ExtensionCompatibility } from '../version.js';

type Admission = 'selectable' | 'retained' | 'unsupported';

/** Compatibility of a validated manifest with the packaged host. Executable
 * identity and workspace approval are checked separately by the callers. */
export function extensionAdmission(
  manifest: Pick<ExtensionManifest, 'runtimeContract' | 'serverRange' | 'serverVersions'>,
  digest: string,
  host: ExtensionCompatibility,
): Admission {
  if (manifest.runtimeContract !== undefined)
    return host.extensionRuntimeContracts.includes(manifest.runtimeContract)
      ? 'selectable'
      : 'unsupported';
  if (supportsServer(manifest, host.version)) return 'selectable';
  if (
    host.extensionRuntimeContracts.includes(host.extensionRetainedContracts[digest] ?? 0) ||
    host.extensionServerCompatibility[digest]?.includes(host.version)
  )
    return 'retained';
  return 'unsupported';
}
