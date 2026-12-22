/**
 * What an automation request still has to do, saved for each of its parts in
 * `automation_requests.progress`. Waking a request, taking it live and its
 * status all read this and nothing else. A part the request does not have is
 * absent; `plan` is the work after calls, the calls themselves, or the plan.
 *
 * Whoever writes `progress` also writes `advance_at`, so a background pass
 * that failed can tell that the request moved on.
 */
export const SETUP_PARTS = ['voice', 'phone', 'plan'] as const;
export type SetupPart = (typeof SETUP_PARTS)[number];
export type PartState =
  /** Done for good: what a person changes afterwards is theirs. */
  | { state: 'live' }
  /** To do, and nothing holds it by itself: its person decides, or another part comes first. */
  | { state: 'open' }
  /** Retainer is checking it and goes on by itself. */
  | { state: 'working' }
  | { state: 'waiting'; waitingFor: 'owner' | 'phone_number' | 'admin'; message?: string }
  | { state: 'stopped'; problem: { code: string; message: string } };
export type SetupProgress = Partial<Record<SetupPart, PartState>>;

export const partsLeft = (progress: SetupProgress) =>
  SETUP_PARTS.filter((part) => progress[part] && progress[part].state !== 'live');

const urgency = (state: PartState) =>
  state.state === 'stopped'
    ? 0
    : state.state === 'working'
      ? 1
      : state.state === 'waiting'
        ? state.waitingFor === 'owner'
          ? 2
          : 3
        : 4;

/** The one part to report for the whole request, or null when none is held or on its way. */
export function headline(progress: SetupProgress) {
  const [first] = partsLeft(progress)
    .map((part) => progress[part] as PartState)
    .sort((a, b) => urgency(a) - urgency(b));
  return first && first.state !== 'open' && first.state !== 'live' ? first : null;
}
