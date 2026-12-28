import { Trans, useLingui } from '@lingui/react/macro';
import type { PageAnswer } from '@retainer/shared';
import { useEffect, useRef, useState } from 'react';

type Attempt = { ok: boolean; answers?: PageAnswer[] | undefined };

/** What the preview says a form or script sent. The page is the author's, so nothing in it is trusted. */
function attemptIn(data: unknown): Attempt | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const message = data as Record<string, unknown>;
  if (message.type !== 'retainer:page-preview' || typeof message.ok !== 'boolean') return undefined;
  const answers = Array.isArray(message.answers)
    ? message.answers.filter(
        (answer): answer is PageAnswer =>
          !!answer &&
          typeof answer === 'object' &&
          typeof answer.name === 'string' &&
          typeof answer.value === 'string',
      )
    : undefined;
  return { ok: message.ok, answers };
}

export function Answers({ answers }: { answers: readonly PageAnswer[] }) {
  if (!answers.length)
    return (
      <p className="text-sm text-muted-foreground">
        <Trans>The form was sent empty.</Trans>
      </p>
    );
  return (
    <dl className="divide-y divide-border rounded-lg border border-border text-sm">
      {answers.map((answer, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: names repeat, and the order is the answer's own.
        <div key={index} className="grid gap-1 px-3 py-2 sm:grid-cols-[minmax(6rem,12rem)_1fr]">
          <dt className="text-muted-foreground wrap-anywhere">
            <bdi>{answer.name}</bdi>
          </dt>
          <dd className="min-w-0 whitespace-pre-wrap wrap-anywhere" dir="auto">
            {answer.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The page on its own address. Its form saves nothing. Key it by the preview's URL. */
export function PreviewFrame({ url, title }: { url: string; title: string }) {
  const { t } = useLingui();
  const frame = useRef<HTMLIFrameElement>(null);
  const [attempt, setAttempt] = useState<Attempt>();
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const next = attemptIn(event.data);
      if (next) setAttempt(next);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);
  return (
    <>
      <iframe
        ref={frame}
        src={url}
        title={title}
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 bg-white"
      />
      {attempt ? (
        <div
          role="status"
          className="grid max-h-[40%] shrink-0 gap-2 overflow-y-auto border-t border-border px-3 py-3 md:px-5"
        >
          <p className="text-sm font-medium">
            {attempt.ok
              ? t`The form works. Nothing was saved. A visitor would have sent:`
              : t`The form was sent, but its answers would be refused. Check the page for the reason.`}
          </p>
          {attempt.ok && attempt.answers ? <Answers answers={attempt.answers} /> : null}
        </div>
      ) : null}
    </>
  );
}
