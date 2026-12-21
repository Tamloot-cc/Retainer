import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionGroup, Button, Dialog, Input, Notice } from '../../ui/index.js';
import { type Slot, scheduleDraft } from './calendar-model.js';

export function ScheduleDialog({
  slot,
  zone,
  onClose,
  onDraft,
  returnFocus,
}: {
  slot: Slot;
  zone: string;
  onClose: () => void;
  onDraft: (text: string) => void;
  returnFocus: () => void;
}) {
  const { t, i18n } = useLingui();
  const [error, setError] = useState<{
    code: 'missing_time' | 'invalid_local_time' | 'end_before_start';
    field: keyof Slot;
  }>();
  const fieldId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const errorId = `${fieldId}-error`;
  useEffect(() => {
    if (error) formRef.current?.querySelector<HTMLInputElement>(`[name="${error.field}"]`)?.focus();
  }, [error]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Ask agent to schedule`}
      description={t`Times are in ${zone}. You can edit the draft in Chat before sending it.`}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        returnFocus();
      }}
    >
      <form
        ref={formRef}
        className="grid gap-4"
        onChange={() => {
          if (error) setError(undefined);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const result = scheduleDraft(
            String(form.get('start')),
            String(form.get('end')),
            zone,
            i18n,
          );
          if (result.errorCode && result.field)
            setError({ code: result.errorCode, field: result.field });
          else if (result.text) onDraft(result.text);
        }}
      >
        <label htmlFor={`${fieldId}-start`} className="grid gap-1.5 text-sm font-medium">
          <Trans>Start</Trans>
          <Input
            id={`${fieldId}-start`}
            type="datetime-local"
            name="start"
            aria-invalid={error?.field === 'start' || undefined}
            aria-describedby={error?.field === 'start' ? errorId : undefined}
            defaultValue={slot.start}
            required
          />
        </label>
        <label htmlFor={`${fieldId}-end`} className="grid gap-1.5 text-sm font-medium">
          <Trans>End</Trans>
          <Input
            id={`${fieldId}-end`}
            type="datetime-local"
            name="end"
            aria-invalid={error?.field === 'end' || undefined}
            aria-describedby={error?.field === 'end' ? errorId : undefined}
            defaultValue={slot.end}
            required
          />
        </label>
        {error ? (
          <div id={errorId}>
            <Notice error>
              {error.code === 'missing_time'
                ? t`Choose a start and end time.`
                : error.code === 'invalid_local_time'
                  ? t`This time is skipped or repeated in this time zone. Choose another time.`
                  : t`Choose an end time after the start.`}
            </Notice>
          </div>
        ) : null}
        <ActionGroup className="justify-end">
          <Button type="button" variant="ghost" onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" variant="primary">
            <Trans>Continue in Chat</Trans>
          </Button>
        </ActionGroup>
      </form>
    </Dialog>
  );
}
