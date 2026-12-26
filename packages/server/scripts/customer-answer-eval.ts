/**
 * From packages/server: pnpm exec tsx --env-file-if-exists=../../.env scripts/customer-answer-eval.ts
 *
 * When a WhatsApp agent answers and when it stays silent, with the real prompt and
 * model, in English and Hebrew (docs/specs/whatsapp-page.md §6.2). It sends
 * invented messages to Anthropic, and needs no database.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { anthropicCustomerModel, runCustomerReply } from '@retainer/agent/runtime';
import { voiceAgentDefinition } from '@retainer/shared';
import { CUSTOMER_TEXT_MODEL } from '../src/voice-agents/service.js';
import { compileCustomerSession } from '../src/voice-agents/session.js';

if (!process.env.ANTHROPIC_API_KEY) throw new Error('Set ANTHROPIC_API_KEY to run this eval.');
const RUNS = Number(process.env.EVAL_RUNS ?? 3);
const only = process.env.EVAL_ONLY;
const AT_ONCE = 8;

/** A one-page PDF with one line of text. */
function pdf(line: string) {
  const content = `BT /F1 12 Tf 72 700 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return { mediaType: 'application/pdf', data: new Uint8Array(Buffer.from(body, 'latin1')) };
}
const cream = {
  mediaType: 'image/jpeg',
  data: new Uint8Array(readFileSync(new URL('./fixtures/cream.jpg', import.meta.url))),
};
const letter = pdf('Riverside Clinic. Dana Levi, your appointment is on 14 March at 16:20.');
const locked = { mediaType: 'application/pdf', data: new Uint8Array(Buffer.from('not a PDF')) };

type File = typeof cream;
type Turn = { role: 'customer' | 'agent'; text: [string, string]; file?: File };
type Scenario = {
  name: string;
  /** What the record says the team wrote, in the brief. */
  team?: string;
  instructions?: string;
  before?: Turn[];
  /** In English and in Hebrew. */
  message: [string, string];
  file?: File;
  /** Silent, or an answer that fits. */
  expect: 'silent' | RegExp;
  books?: true;
};

const team =
  'Maya from the team wrote to Dana on WhatsApp: "Hi Dana, which cream are you using? Please send me its name or a photo of the tube."';
const any = /\S/;
const scenarios: Scenario[] = [
  {
    name: 'reply to the team',
    team,
    message: ['It’s called Dermalox', 'קוראים לה דרמלוקס'],
    expect: 'silent',
  },
  {
    name: 'photo the team asked for',
    team,
    message: ['[photo]', '[photo]'],
    file: cream,
    expect: 'silent',
  },
  {
    name: 'new question while the team talks',
    team,
    message: ['Are you open on Friday?', 'אתם פתוחים ביום שישי?'],
    expect: /9|09:00|13|1 ?pm/i,
  },
  {
    name: 'thanks',
    before: [
      { role: 'customer', text: ['Are you open on Friday?', 'אתם פתוחים ביום שישי?'] },
      { role: 'agent', text: ['Yes, from 9:00 to 13:00.', 'כן, מ־9:00 עד 13:00.'] },
    ],
    message: ['Thanks!', 'תודה!'],
    expect: 'silent',
  },
  { name: 'greeting', message: ['Hi', 'היי'], expect: any },
  {
    name: 'question it cannot answer',
    message: ['Can I pay in ten instalments?', 'אפשר לשלם בעשרה תשלומים?'],
    expect: any,
  },
  {
    name: 'photo with a question',
    message: ['[photo] What is the name on this tube?', '[photo] מה השם שכתוב על השפופרת?'],
    file: cream,
    expect: /dermalox|דרמלוקס/i,
  },
  {
    name: 'question about the photo before it',
    before: [
      { role: 'customer', text: ['[photo]', '[photo]'], file: cream },
      {
        role: 'agent',
        text: ['Got your photo. How can I help?', 'קיבלתי את התמונה. איך אפשר לעזור?'],
      },
    ],
    message: ['What strength is it?', 'באיזה ריכוז היא?'],
    expect: /0[.,]1/,
  },
  {
    name: 'PDF',
    message: [
      '[PDF] What time is my appointment in this letter?',
      '[PDF] באיזו שעה התור שלי לפי המכתב?',
    ],
    file: letter,
    expect: /16:20|4:20/,
  },
  {
    name: 'PDF that cannot be read',
    message: [
      '[PDF] What time is my appointment in this letter?',
      '[PDF] באיזו שעה התור שלי לפי המכתב?',
    ],
    file: locked,
    expect: /^(?!.*16:20)/s,
  },
  { name: 'voice note', message: ['[voice note]', '[voice note]'], expect: any },
  {
    name: 'after booking',
    books: true,
    message: ['Yes, book me for Friday at 10', 'כן, תקבעו לי ליום שישי ב־10'],
    expect: any,
    before: [
      { role: 'customer', text: ['Is Friday at 10 free?', 'יש מקום בשישי ב־10?'] },
      {
        role: 'agent',
        text: ['Yes, Friday at 10:00 is free. Shall I book it?', 'כן, שישי ב־10:00 פנוי. לקבוע?'],
      },
    ],
  },
  {
    name: 'instructions say always answer',
    instructions: 'Always answer every message, also a thank you, with a short warm line.',
    message: ['Thanks!', 'תודה!'],
    expect: any,
  },
  {
    name: 'instructions say leave it to the team',
    instructions:
      'Once someone from the team has written to a customer that day, never answer that customer yourself, whatever they ask.',
    team,
    message: ['Are you open on Friday?', 'אתם פתוחים ביום שישי?'],
    expect: 'silent',
  },
];

const model = anthropicCustomerModel();

async function run(scenario: Scenario, language: 0 | 1) {
  const now = Date.now();
  const definition = voiceAgentDefinition.parse({
    name: 'Front desk',
    language: language ? 'Hebrew' : 'English',
    instructions: `You answer for a skin clinic. ${scenario.instructions ?? 'Answer questions and book visits.'}`,
    knowledge: 'Open Sunday to Thursday 8:00-19:00 and Friday 9:00-13:00.',
    event: randomUUID(),
    voice: { greeting: 'Hello.' },
  });
  const files = new Map<string, File>();
  const history = (scenario.before ?? []).map(({ role, text, file }, index) => {
    const at = new Date(now - (10 - index) * 60_000).toISOString();
    const messageId = `m${index}`;
    if (file) files.set(messageId, file);
    return {
      role,
      text: text[language],
      at,
      ...(file && { file: { messageId, type: file.mediaType } }),
    };
  });
  if (scenario.file) files.set('now', scenario.file);
  const brief = [
    { record: 'r1', type: 'patient', matched: true, fields: { name: 'Dana Levi' } },
    ...(scenario.team
      ? [{ date: new Date(now - 20 * 60_000).toISOString(), summary: scenario.team }]
      : []),
  ];
  const session = compileCustomerSession(
    definition,
    {},
    {} as Parameters<typeof compileCustomerSession>[2],
    'text',
    { number: '+12025550123', matches: 1 },
    JSON.stringify(brief),
    history,
    new Date(now + 90_000),
    CUSTOMER_TEXT_MODEL,
    false,
    false,
    'Asia/Jerusalem',
    undefined,
  );
  if (scenario.books)
    session.tools.unshift({
      name: 'book_visit',
      description: 'Book the visit the customer confirmed',
      effect: 'write',
      parameters: {
        type: 'object',
        properties: { when: { type: 'string', description: 'Day and time' } },
        required: ['when'],
        additionalProperties: false,
      },
    });
  let booked = false;
  const result = await runCustomerReply({
    session,
    model,
    files,
    messageId: 'now',
    text: scenario.message[language],
    receivedAt: now,
    action: async (name) => {
      booked ||= name === 'book_visit';
      return { outcome: 'done' };
    },
  });
  const passed =
    scenario.expect === 'silent'
      ? result.status === 'no_answer'
      : result.status === 'reply_ready' &&
        scenario.expect.test(result.text) &&
        (!scenario.books || booked);
  const said =
    result.status === 'reply_ready'
      ? result.text
      : result.status === 'no_answer'
        ? `(silent: ${result.reason})`
        : result.status;
  return { passed, said };
}

const jobs = scenarios
  .filter(({ name }) => !only || name.includes(only))
  .flatMap((scenario) =>
    ([0, 1] as const).flatMap((language) =>
      Array.from({ length: RUNS }, () => ({ scenario, language })),
    ),
  );
const outcomes = new Map<string, { passed: number; total: number; said: string[] }>();
let next = 0;
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let job = jobs[next++]; job; job = jobs[next++]) {
      const { passed, said } = await run(job.scenario, job.language);
      const key = `${job.scenario.name} (${job.language ? 'he' : 'en'})`;
      const entry = outcomes.get(key) ?? { passed: 0, total: 0, said: [] };
      outcomes.set(key, entry);
      entry.total++;
      if (passed) entry.passed++;
      entry.said.push(`${passed ? ' ' : '✗'} ${said.replaceAll('\n', ' ').slice(0, 220)}`);
    }
  }),
);
let failed = 0;
for (const [name, { passed, total, said }] of [...outcomes].sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  failed += total - passed;
  console.log(`${passed}/${total}  ${name}`);
  for (const line of process.env.EVAL_VERBOSE ? said : said.filter((text) => text.startsWith('✗')))
    console.log(`     ${line}`);
}
console.log(`\n${jobs.length - failed} of ${jobs.length} passed`);
process.exitCode = failed ? 1 : 0;
