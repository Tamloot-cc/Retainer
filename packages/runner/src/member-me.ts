import type { JobSdkDescription } from './job-types.js';

/** The keys of every member field the plan's objects have. */
export const memberFieldKeys = (description: JobSdkDescription): string[] => [
  ...new Set(
    description.objects.flatMap(({ schema }) =>
      schema.fields.filter((field) => field.type === 'member').map((field) => field.key),
    ),
  ),
];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where plan source writes `me` as a member field's value or condition, as in
 * `{ assignee: 'me' }`, `{ assignee: { in: ['me'] } }` or `{ assignee: ['me'] }`.
 * No person asks in a job, so the check refuses it before approval
 * (member-field spec 6). A value built in a variable is refused at run time.
 */
export function memberMePositions(
  source: string,
  keys: readonly string[],
): { line: number; column: number; field: string }[] {
  if (!keys.length) return [];
  const code = withoutComments(source);
  const name = keys.map(escaped).join('|');
  const me = String.raw`(?:'me'|"me"|\`me\`)`;
  const list = String.raw`\[[^\[\]{}]*?${me}[^\[\]{}]*?\]`;
  const operator = String.raw`\{[^{}]*?:\s*(?:${me}|${list})[^{}]*?\}`;
  const pattern = new RegExp(
    String.raw`(?<![\w$])(['"]?)(${name})\1\s*:\s*(?:${me}|${list}|${operator})`,
    'gi',
  );
  return [...code.matchAll(pattern)].map((match) => {
    const before = code.slice(0, match.index).split('\n');
    return {
      line: before.length,
      column: (before.at(-1)?.length ?? 0) + 1,
      field: match[2] as string,
    };
  });
}

/** Comments blanked out in place, so positions stay the same. Strings are left as they are. */
const withoutComments = (source: string) =>
  source.replace(
    /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (text) => (/^\/[/*]/.test(text) ? text.replace(/[^\n]/g, ' ') : text),
  );
