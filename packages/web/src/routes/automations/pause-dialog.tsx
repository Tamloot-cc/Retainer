import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationOverview } from '@retainer/shared';
import { Button, Dialog } from '../../ui/index.js';
import { countFocus, type FocusWords } from '../jobs/plain.js';

/** Says what pausing stops, in each channel this automation uses. */
export function PauseDialog({
  name,
  overview,
  focus,
  onClose,
  onConfirm,
}: {
  name: string;
  overview: AutomationOverview;
  focus: FocusWords;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  const { channels, jobs, follows } = overview;
  const uses = (kind: string) => channels.find((channel) => channel.kind === kind && channel.on);
  const lines = [
    follows && jobs.active
      ? channels.length
        ? t`In progress: ${countFocus(focus, jobs.active)}. They stay where they are, and nothing is sent to them.`
        : t`In progress: ${countFocus(focus, jobs.active)}. They stay where they are.`
      : null,
    uses('email') ? t`Email waits in the inbox.` : null,
    uses('whatsapp')?.answers ? t`WhatsApp messages get no answer.` : null,
    uses('phone')?.answers ? t`Callers hear that the line is unavailable right now.` : null,
  ].filter((line): line is string => !!line);
  return (
    <Dialog
      open
      title={t`Pause ${name}?`}
      description={
        channels.length > 1
          ? t`Everything stops, in every channel, until you resume.`
          : t`Everything stops until you resume.`
      }
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {lines.length ? (
        <ul className="flex list-disc flex-col gap-1 ps-4.5 text-sm">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      {channels.length > 1 ? (
        <p className="text-sm text-muted-foreground">
          <Trans>To stop only one channel, turn it off in Setup.</Trans>
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button touch autoFocus onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          touch
          variant="primary"
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          <Trans>Pause</Trans>
        </Button>
      </div>
    </Dialog>
  );
}
