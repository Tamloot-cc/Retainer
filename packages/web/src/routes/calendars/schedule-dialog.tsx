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
  const [error, setError] = useState<{ message: string; field: keyof Slot }>();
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
      title="Ask agent to schedule"
      description={`Times are in ${zone}. You can edit the draft in Chat before sending it.`}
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
          const result = scheduleDraft(String(form.get('start')), String(form.get('end')), zone);
          if (result.error && result.field)
            setError({ message: result.error, field: result.field });
          else if (result.text) onDraft(result.text);
        }}
      >
        <label htmlFor={`${fieldId}-start`} className="grid gap-1.5 text-sm font-medium">
          Start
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
          End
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
            <Notice error>{error.message}</Notice>
          </div>
        ) : null}
        <ActionGroup className="justify-end">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            Continue in Chat
          </Button>
        </ActionGroup>
      </form>
    </Dialog>
  );
}
