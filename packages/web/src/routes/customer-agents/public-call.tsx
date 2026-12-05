import type { CustomerTestAdmission } from '@retainer/sdk';
import { useEffect, useRef, useState } from 'react';
import { updatingFetch } from '../../api/maintenance.js';
import { Button, Loading, Muted, Notice, Page } from '../../ui/index.js';
import { browserCustomerCall } from './audio.js';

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
    throw new Error(
      response.status === 404
        ? 'This link is not available.'
        : (body.error?.message ?? 'Something went wrong.'),
    );
  }
  return body;
}

/** A customer agent's public web link (spec §9): no sign-in, a browser check, a talk button. */
export function PublicCall({ slug }: { slug: string }) {
  const base = `/customer-agents/lines/${encodeURIComponent(slug)}`;
  const [line, setLine] = useState<{ name: string; siteKey: string }>();
  const [error, setError] = useState<string>();
  const [token, setToken] = useState<string>();
  const [status, setStatus] = useState<string | null>(null);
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
      (e: Error) => !controller.signal.aborted && setError(e.message),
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
          callback: (value: string) => setToken(value),
          'expired-callback': () => setToken(undefined),
          'error-callback': () => setToken(undefined),
        });
        widget.current = { turnstile, id };
      },
      (e: Error) => !cancelled && setError(e.message),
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
          if (message !== 'Call connected') setOpen(false);
        },
      );
      setOpen(true);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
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

  if (!line)
    return (
      <Page title="Talk to us">
        {error ? <Notice error>{error}</Notice> : <Loading>Loading…</Loading>}
      </Page>
    );
  return (
    <Page title={line.name}>
      <div className="max-w-md space-y-4">
        <Muted>
          Talk to {line.name} in your browser. Your browser asks for the microphone when the call
          starts.
        </Muted>
        <div ref={challenge} />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            disabled={!open && (!token || connecting)}
            onClick={() => (open ? end() : void start())}
          >
            {open ? 'End call' : connecting ? 'Connecting…' : 'Talk'}
          </Button>
          <span role="status" className="text-sm">
            {status}
          </span>
        </div>
        {error && <Notice error>{error}</Notice>}
      </div>
    </Page>
  );
}
