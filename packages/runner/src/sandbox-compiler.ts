import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutineProblem } from '@retainer/shared';

const SANDBOX_GLOBALS = `
declare const console: {
  log(...data: unknown[]): void;
  info(...data: unknown[]): void;
  warn(...data: unknown[]): void;
  error(...data: unknown[]): void;
};
`;

const require = createRequire(import.meta.url);
function tscPath() {
  return join(require.resolve('typescript/package.json'), '..', 'bin', 'tsc');
}

export type Checked = { problems: RoutineProblem[]; js?: string; dir: string };

/**
 * Type-checks sandbox code against the workspace's types and emits its
 * JavaScript. `check: false` only emits: the code passed against these types.
 */
export async function typeCheck(
  types: string,
  code: string,
  check: boolean,
  signal: AbortSignal,
  contextType = 'never',
  returnType = 'unknown',
): Promise<Checked> {
  // The permission model matches real paths; macOS's tmpdir is a symlink.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'routine-')));
  await writeFile(join(dir, 'retainer.d.ts'), `${types}\n${SANDBOX_GLOBALS}`);
  // A file name the code cannot know, so no import resolves, its own file
  // included: the sandbox loads nothing but the routine.
  const source = `routine-${randomUUID()}`;
  await writeFile(join(dir, `${source}.ts`), code);
  // The exported `main` must take the context this routine is called with,
  // as Macro checks a step's `main` against its `StepContext`.
  if (check)
    await writeFile(
      join(dir, MAIN_CHECK),
      `import { main } from './${source}.js';\nexport const routineMain: (context: ${contextType}) => ${returnType} = main;\n`,
    );
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'es2023',
        module: 'esnext',
        moduleResolution: 'bundler',
        lib: ['es2023'],
        types: [],
        outDir: 'out',
        rootDir: '.',
        noEmitOnError: false,
        skipLibCheck: true,
        pretty: false,
        ...(check ? {} : { noCheck: true }),
      },
      files: ['retainer.d.ts', `${source}.ts`, ...(check ? [MAIN_CHECK] : [])],
    }),
  );
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [tscPath(), '-p', dir], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    });
    let text = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (text.length < 200000) text += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (text.length < 200000) text += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', () => resolve(text));
  });
  const problems = parseProblems(output);
  let js: string | undefined;
  try {
    js = await readFile(join(dir, 'out', `${source}.js`), 'utf8');
  } catch {
    js = undefined;
  }
  if (!js && !problems.length)
    problems.push({ part: 'code', code: 'check_failed', message: 'the code did not compile' });
  return { problems, ...(js ? { js } : {}), dir };
}

/** The file that checks the exported `main` is callable; its errors are `missing_main`. */
const MAIN_CHECK = 'main-check.ts';

/** `routine.ts(3,9): error TS2322: message` lines, with their continuation lines. */
export function parseProblems(output: string): RoutineProblem[] {
  const problems: RoutineProblem[] = [];
  for (const line of output.split('\n')) {
    const match = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (match) {
      const [, file, row, column, code, message] = match;
      problems.push(
        file?.endsWith(MAIN_CHECK)
          ? {
              part: 'code',
              code: 'missing_main',
              message: `export a function named main: ${message}`,
            }
          : {
              part: 'code',
              ...(file && /routine(-[0-9a-f-]+)?\.ts$/.test(file)
                ? { at: `${row}:${column}` }
                : {}),
              code: code as string,
              message: message as string,
            },
      );
    } else if (/^\s+\S/.test(line) && problems.length) {
      const last = problems[problems.length - 1] as RoutineProblem;
      if (last.message.length < 2000) last.message += `\n${line.trim()}`;
    }
    if (problems.length >= 50) break;
  }
  return problems;
}
