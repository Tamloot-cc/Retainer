import type { RoutineReport, RoutineVersionView } from '@retainer/shared';
import { CodeBlock, Disclosure, Muted, Section, Stack } from '../../ui/index.js';
import { FlowChart, hasFlowStart } from './flow-chart.js';
import { gapText, VERDICTS } from './model.js';

/**
 * One version as an admin reviews it, each part labelled by who wrote it
 * (routines spec §5.2, item 4): Retainer's facts first, since they are
 * generated from the routine itself; then the agent's summary and report.
 * Where each part comes from sits behind an info button, and the flow chart
 * and the code are folded away, so the page leads with what it does.
 */
export function VersionDetails({ version }: { version: RoutineVersionView }) {
  return (
    <Stack>
      <Section
        title="What it does"
        hint="Retainer writes these sentences from the routine itself, not from the agent's words, so you can rely on them."
      >
        {version.facts.length ? (
          <ul aria-label="Retainer's facts" className="flex list-disc flex-col gap-1 pl-5 text-sm">
            {version.facts.map((fact) => (
              <li key={fact}>{fact}</li>
            ))}
          </ul>
        ) : (
          <Muted>Retainer could not describe this version.</Muted>
        )}
      </Section>
      <Section
        title="The agent's summary"
        hint="Written by the agent that built it. Retainer does not check it."
      >
        <p className="text-sm">{version.summary}</p>
        <Report report={version.report} />
      </Section>
      <div className="flex flex-col gap-2">
        {version.flow && hasFlowStart(version) ? (
          <Disclosure summary="Flow chart">
            <div className="border-t border-border p-2">
              <FlowChart manifest={version.manifest} facts={version.facts} flow={version.flow} />
            </div>
          </Disclosure>
        ) : null}
        <CodeBlock summary="Code" code={version.code} />
      </div>
    </Stack>
  );
}

/** The agent's verdict: a muted line when it is full, else the verdict and its gaps. */
export function Report({ report }: { report: RoutineReport }) {
  if (report.verdict === 'full') return <Muted small>{VERDICTS.full}</Muted>;
  return (
    <Stack>
      <p className="text-sm">{VERDICTS[report.verdict]}</p>
      {report.gaps.length ? <Gaps gaps={report.gaps} /> : null}
    </Stack>
  );
}

/** What the routine leaves out, why, and what would make it possible. */
export function Gaps({ gaps }: { gaps: RoutineReport['gaps'] }) {
  return (
    <ul
      aria-label="What it leaves out"
      className="flex flex-col divide-y divide-border rounded-lg border border-border"
    >
      {gaps.map((gap) => (
        <li key={`${gap.reason}:${gap.part}`} className="flex flex-col gap-0.5 px-3 py-2.5 text-sm">
          <span className="font-medium">“{gap.part}”</span>
          <span>{gapText(gap.reason)}</span>
          <span className="text-muted-foreground">What would fix it: {gap.fix}</span>
        </li>
      ))}
    </ul>
  );
}
