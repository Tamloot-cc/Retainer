import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { OperationFailure } from '../automations/failure.js';
import { useOnceKey } from './state.js';

/** One box to write in and the button that sends it. Sending the same words again after an error sends them once. */
export function SendBox<T>({
  label,
  action,
  send,
  onSent,
  onSettled,
}: {
  label: string;
  action: string;
  send: (input: { text: string; idempotencyKey: string }) => Promise<T>;
  onSent?: (result: T) => void;
  onSettled?: () => unknown;
}) {
  const [text, setText] = useState('');
  const once = useOnceKey();
  const { mutate, isPending, error } = useMutation({
    mutationFn: (value: string) => send({ text: value, idempotencyKey: once.keyFor(value) }),
    onSuccess: (result) => {
      once.done();
      setText('');
      onSent?.(result);
    },
    onSettled,
  });
  const ready = !isPending && !!text.trim();
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) mutate(text.trim());
      }}
    >
      <div className="flex items-end gap-2">
        <textarea
          aria-label={label}
          placeholder={label}
          dir="auto"
          rows={1}
          maxLength={8000}
          value={text}
          onKeyDown={submitOnShortcut}
          onChange={(event) => setText(event.target.value)}
          className="field-sizing-content max-h-48 min-h-11 min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2.5 text-base md:min-h-9 md:py-2 md:text-sm"
        />
        <Button
          type="submit"
          touch
          variant="primary"
          className="h-11 md:h-9"
          disabled={!ready}
          shortcut={SUBMIT_SHORTCUT}
        >
          {action}
        </Button>
      </div>
      {error ? (
        <Notice error>
          <OperationFailure error={error} />
        </Notice>
      ) : null}
    </form>
  );
}
