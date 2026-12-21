import { RetainerApiError } from '@retainer/sdk';
import { QueryClient } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { updatingFetch } from '../api/maintenance.js';
import { NetworkError, readWithStaleData } from '../api/read-errors.js';
import { renderLocalized as render } from '../test-render.js';
import { QueryError } from './state.js';

afterEach(() => vi.restoreAllMocks());

describe('request recovery', () => {
  it('names the failed read and provides connection guidance', () => {
    render(
      <QueryError
        error={new NetworkError(new TypeError('Failed to fetch'))}
        title="Couldn’t load people"
        retry={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t load people');
    expect(screen.getByText('Couldn’t reach Retainer. Check your connection.')).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('gives guidance for rejected input without exposing raw diagnostics', () => {
    render(
      <QueryError
        error={new RetainerApiError(422, 'invalid_input', 'Stage is required.')}
        title="Couldn’t check this view"
      />,
    );
    expect(screen.getByText('Check the fields or filters and try again.')).toBeTruthy();
    expect(screen.queryByText('Stage is required.')).toBeNull();
  });

  it('distinguishes a removed resource from a transient failure', () => {
    render(
      <QueryError
        error={new RetainerApiError(404, 'record_deleted', 'Record deleted')}
        title="Couldn’t load this record"
        retry={vi.fn()}
      />,
    );
    expect(screen.getByText('This record was deleted.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('forgets a stale snapshot after denial and keeps it hidden through the next network failure', async () => {
    const client = new QueryClient();
    const queryKey = ['recordings'];
    const inconsistentStates: string[] = [];
    const unsubscribe = client.getQueryCache().subscribe(({ query }) => {
      if (query.state.status === 'success' && query.state.data === undefined)
        inconsistentStates.push(query.queryHash);
    });
    const load = vi.fn<() => Promise<string>>().mockResolvedValueOnce('Last loaded recordings');
    const fetch = () =>
      client.fetchQuery({
        queryKey,
        queryFn: (context) => readWithStaleData(context, load),
        retry: false,
      });
    try {
      await fetch();
      load.mockRejectedValueOnce(new NetworkError(undefined));
      await expect(fetch()).rejects.toBeInstanceOf(NetworkError);
      expect(client.getQueryData(queryKey)).toBe('Last loaded recordings');
      load.mockRejectedValueOnce(new RetainerApiError(403, 'forbidden', 'Denied'));
      await expect(fetch()).rejects.toMatchObject({ status: 403 });
      expect(client.getQueryData(queryKey)).toBeUndefined();
      load.mockRejectedValueOnce(new NetworkError(undefined));
      await expect(fetch()).rejects.toBeInstanceOf(NetworkError);
      expect(client.getQueryData(queryKey)).toBeUndefined();
      load.mockResolvedValueOnce('Fresh recordings');
      await expect(fetch()).resolves.toBe('Fresh recordings');
      expect(inconsistentStates).toEqual([]);
    } finally {
      unsubscribe();
      client.clear();
    }
  });

  it('passes through cancellations and sends a disconnected write only once', async () => {
    const fetch = vi.spyOn(window, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(updatingFetch('/v1/records/1', { method: 'PATCH' })).rejects.toBeInstanceOf(
      NetworkError,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      updatingFetch('/v1/records/1', { signal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
