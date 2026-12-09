import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function startSandbox(dir: string, javascript: string, prelude: string) {
  await writeFile(join(dir, 'routine.mjs'), javascript);
  await writeFile(join(dir, 'run.mjs'), prelude);
  const child = spawn(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${dir}`,
      '--disallow-code-generation-from-strings',
      '--max-old-space-size=192',
      '--no-warnings',
      join(dir, 'run.mjs'),
    ],
    { cwd: dir, env: {}, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child.stdin.on('error', () => {});
  return child;
}
