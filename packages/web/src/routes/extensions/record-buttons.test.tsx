import type { ExtensionRecordButton } from '@retainer/extension';
import type { Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useCallback, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { ReportContext, type ReportFn } from '../state.js';
import { ExtensionRecordButtons } from './record-buttons.js';

const enrich = {
  installationId: 'installation',
  functionId: 'f2a76368-d95d-4020-a8e9-099b1e5ceda4',
  label: 'Enrich now',
} as ExtensionRecordButton;
const check = { ...enrich, functionId: 'another-extension', label: 'Check company' };

type Run = Awaited<ReturnType<typeof api.extensionRecordButtonRun>>;

const errors = vi.fn();
function Reports({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<ReactNode>(null);
  const report = useCallback<ReportFn>((next, options) => {
    if (options?.error) errors();
    setMessage(next);
  }, []);
  return (
    <ReportContext.Provider value={report}>
      {children}
      <div role="status">{message}</div>
    </ReportContext.Provider>
  );
}

/** Presses the button on a record whose run has already ended as `run`. */
async function press(button: ExtensionRecordButton, run: Partial<Run> | Error) {
  vi.spyOn(api, 'extensionRecordButtons').mockResolvedValue({ buttons: [button] });
  const start = vi
    .spyOn(api, 'runExtensionRecordButton')
    .mockResolvedValue({ id: 'run' } as Awaited<ReturnType<typeof api.runExtensionRecordButton>>);
  const watch = vi.spyOn(api, 'extensionRecordButtonRun');
  if (run instanceof Error) watch.mockRejectedValue(run);
  else watch.mockResolvedValue(run as Run);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={
          {
            session: {
              actor: { type: 'user', id: 'member' },
              scopes: ['read', 'write'],
              workspace: { id: 'workspace' },
            } as Session,
            schema: { objects: [] },
          } as never
        }
      >
        <Reports>
          <ExtensionRecordButtons object="company" recordId="company-1" />
        </Reports>
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  const control = await screen.findByRole('button', { name: button.label });
  await userEvent.click(control);
  expect(start).toHaveBeenCalledExactlyOnceWith(button, 'company-1');
  // It can be pressed again once the outcome is known.
  await waitFor(() => expect(control.getAttribute('aria-disabled')).toBe('false'));
}

afterEach(() => {
  vi.restoreAllMocks();
  errors.mockReset();
});

it.each([
  [enrich, 'matched_shortcut', '“Enrich now” finished.'],
  [enrich, 'nothing_to_fill', '“Enrich now” finished. All mapped fields already have values.'],
  [enrich, 'no_domain', 'Enrichment skipped. Add a company domain and try again.'],
  [enrich, 'no_match', 'Enrichment skipped. No confident match was found.'],
  [enrich, 'no_match_model_unavailable', 'Enrichment skipped. No confident match was found.'],
  // These codes mean something only for the built-in enrichment buttons.
  [check, 'no_domain', '“Check company” finished.'],
  [check, 'no_match', '“Check company” finished.'],
])('$label reports the $1 outcome', async (button, code, message) => {
  await press(button, { status: 'succeeded', code });
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(errors).not.toHaveBeenCalled();
});

it('reports a run that failed as an error', async () => {
  await press(enrich, { status: 'failed' });
  expect(screen.getByRole('status').textContent).toBe('“Enrich now” ended with status: Failed.');
  expect(errors).toHaveBeenCalledOnce();
});

it('says when the outcome could not be checked', async () => {
  await press(enrich, new Error('offline'));
  expect(screen.getByRole('status').textContent).toBe('Couldn’t check the status of “Enrich now”.');
  expect(errors).toHaveBeenCalledOnce();
});
