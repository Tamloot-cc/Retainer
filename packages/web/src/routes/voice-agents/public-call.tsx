import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { CustomerTestAdmission } from '@retainer/sdk';
import { AudioLines, Phone, PhoneOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { updatingFetch } from '../../api/maintenance.js';
import { Button, Loading, Notice } from '../../ui/index.js';
import { type BrowserCallState, browserCustomerCall, CALL_STATUS } from './audio.js';

type Turnstile = {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(widget: string): void;
  remove(widget: string): void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading: Promise<Turnstile> | undefined;
function loadTurnstile() {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    if (window.turnstile) return resolve(window.turnstile);
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error('No Turnstile'));
    script.onerror = () => {
      loading = undefined;
      reject(new Error('The browser check could not load.'));
    };
    document.head.append(script);
  });
  return loading;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await updatingFetch(path, {
    ...init,
    credentials: 'omit',
    headers: init?.body ? { 'content-type': 'application/json' } : {},
  });
  const body = (await response.json().catch(() => ({}))) as T & {
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new Response(null, { status: response.status });
  }
  return body;
}

/** A voice agent's public web link (spec §9): no sign-in, a browser check, a talk button. */
export function PublicCall({ slug }: { slug: string }) {
  const { t, i18n } = useLingui();
  const base = `/voice-agents/lines/${encodeURIComponent(slug)}`;
  const [line, setLine] = useState<{ name: string; siteKey: string }>();
  const [error, setError] = useState<MessageDescriptor>();
  const [token, setToken] = useState<string>();
  const [status, setStatus] = useState<BrowserCallState>(null);
  const [connecting, setConnecting] = useState(false);
  const [open, setOpen] = useState(false);
  const challenge = useRef<HTMLDivElement>(null);
  const widget = useRef<{ turnstile: Turnstile; id: string } | undefined>(undefined);
  const hangUp = useRef<(() => void) | undefined>(undefined);
  const startRequest = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    request<{ name: string; siteKey: string }>(base, { signal: controller.signal }).then(
      (found) => {
        setLine(found);
        document.title = found.name;
      },
      (e: unknown) =>
        !controller.signal.aborted &&
        setError(
          e instanceof Response && e.status === 404
            ? msg`This link is not available.`
            : msg`Couldn’t open the call. Check your connection and reload.`,
        ),
    );
    return () => {
      controller.abort();
      startRequest.current?.abort();
      hangUp.current?.();
    };
  }, [base]);

  useEffect(() => {
    const element = challenge.current;
    if (!line || !element) return;
    let cancelled = false;
    loadTurnstile().then(
      (turnstile) => {
        if (cancelled) return;
        const id = turnstile.render(element, {
          sitekey: line.siteKey,
          size: 'flexible',
          callback: (value: string) => setToken(value),
          'expired-callback': () => setToken(undefined),
          'error-callback': () => setToken(undefined),
        });
        widget.current = { turnstile, id };
      },
      () => !cancelled && setError(msg`The browser check could not load. Reload to try again.`),
    );
    return () => {
      cancelled = true;
      if (widget.current) widget.current.turnstile.remove(widget.current.id);
      widget.current = undefined;
    };
  }, [line]);

  const start = async () => {
    const used = token;
    if (!used) return;
    const controller = new AbortController();
    startRequest.current = controller;
    setError(undefined);
    setStatus(null);
    setConnecting(true);
    // A token is good for one start; the next call needs a fresh check.
    setToken(undefined);
    if (widget.current) widget.current.turnstile.reset(widget.current.id);
    try {
      hangUp.current = await browserCustomerCall(
        () =>
          request<CustomerTestAdmission>(`${base}/start`, {
            method: 'POST',
            signal: controller.signal,
            body: JSON.stringify({ turnstileToken: used }),
          }),
        (message) => {
          setStatus(message);
          if (message !== 'connected') setOpen(false);
        },
      );
      setOpen(true);
    } catch {
      if (!controller.signal.aborted)
        setError(
          msg`Couldn’t start the call. Check microphone access and your connection before trying again.`,
        );
    } finally {
      if (startRequest.current === controller) {
        startRequest.current = undefined;
        if (!controller.signal.aborted) setConnecting(false);
      }
    }
  };

  const end = () => {
    hangUp.current?.();
    hangUp.current = undefined;
    setOpen(false);
    setStatus(null);
  };

  return (
    <main className="grid min-h-dvh place-items-center px-2 py-8 sm:px-4">
      <section className="flex w-full min-w-0 max-w-sm flex-col items-center gap-5 text-center">
        <div className="grid size-20 place-items-center rounded-full bg-muted text-primary">
          <AudioLines aria-hidden size={36} strokeWidth={1.5} />
        </div>
        <h1 dir="auto" className="max-w-full wrap-anywhere text-2xl font-semibold tracking-tight">
          {line?.name ?? t`Talk to us`}
        </h1>
        {line ? (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              {(status ? i18n._(CALL_STATUS[status]) : null) ||
                (open || connecting
                  ? t`Connecting…`
                  : t`Allow microphone access to talk in your browser.`)}
            </p>
            <div ref={challenge} className="w-full empty:hidden" />
            <Button
              className="h-12 min-w-40 rounded-full text-base"
              variant={open ? 'destructive' : 'primary'}
              disabled={!open && (!token || connecting)}
              onClick={() => (open ? end() : void start())}
            >
              {open ? <PhoneOff size={18} aria-hidden /> : <Phone size={18} aria-hidden />}
              {open ? t`End call` : connecting ? t`Connecting…` : t`Talk`}
            </Button>
          </>
        ) : (
          !error && (
            <Loading>
              <Trans>Loading…</Trans>
            </Loading>
          )
        )}
        {error && <Notice error>{i18n._(error)}</Notice>}
      </section>
    </main>
  );
}
