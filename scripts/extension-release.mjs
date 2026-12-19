import { satisfiesServerRange } from '../packages/extension/dist/index.js';

/** Release policy shared by artifact generation and its real-Git tests. */
export function extensionRelease(git, development) {
  const commit = git('rev-parse', 'HEAD');
  if (!development) {
    if (git('status', '--porcelain'))
      throw new Error('production extension artifacts require a clean main commit');
    try {
      // CI checks out a SHA in detached HEAD; a branch's name alone proves nothing.
      git('merge-base', '--is-ancestor', commit, 'origin/main');
    } catch {
      throw new Error('production extension artifacts require a commit on origin/main');
    }
  }
  const ordinal = Number(git('rev-list', '--count', 'HEAD'));
  if (!Number.isSafeInteger(ordinal) || ordinal < 1)
    throw new Error('cannot establish an immutable extension release version');
  // Main is append-only. A new main commit never republishes a prior version.
  return { commit, development, version: development ? '1.0.0' : `1.0.${ordinal}` };
}

// The reviewed server range first-party releases declare. Widen it only after
// testing the releases on the new server line; a patch inside it needs no new
// release. Existing hosted installs outside the range need a reviewed manifest
// digest for the exact server version. The packaged server must be in range.
export const REVIEWED_SERVER_RANGE =
  '>=1.1.0 <1.2.0 || >=2.0.0 <2.1.0 || >=3.0.0 <3.1.0 || >=4.0.0 <4.1.0 || >=5.0.0 <5.1.0';
export function extensionServerRange(currentVersion, range = REVIEWED_SERVER_RANGE) {
  if (!satisfiesServerRange(currentVersion, range))
    throw new Error('first-party extension compatibility must be reviewed for this server version');
  return range;
}
