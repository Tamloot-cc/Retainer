import { useLingui } from '@lingui/react/macro';
import {
  type ErrorComponentProps,
  lazyRouteComponent as routerLazyRouteComponent,
} from '@tanstack/react-router';
import { Component, type ReactNode, useEffect } from 'react';
import { Page } from '../ui/index.js';
import { LocalizedQueryError } from './state.js';

const moduleImportFailure =
  /^(Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module)/;

class RouteModuleError extends Error {
  constructor(
    readonly retryKey: string,
    cause: Error,
  ) {
    super('Retainer couldn’t load this page.', { cause });
  }
}

export async function loadModule<Module>(name: string, importer: () => Promise<Module>) {
  const retryKey = `retainer:module-reload:${name}`;
  let loaded: Module;
  try {
    loaded = await importer();
  } catch (error) {
    if (error instanceof TypeError && moduleImportFailure.test(error.message)) {
      // Safari uses one message for every missing chunk. Track the import
      // instead of using the router's once-per-message session guard.
      throw new RouteModuleError(retryKey, error);
    }
    throw error;
  }
  try {
    sessionStorage.removeItem(retryKey);
  } catch {
    // Module loading works even when storage is unavailable.
  }
  return loaded;
}

export function lazyRouteComponent<
  Module extends Record<string, unknown>,
  Key extends keyof Module,
>(importer: () => Promise<Module>, exportName: Key) {
  return routerLazyRouteComponent(() => loadModule(String(exportName), importer), exportName);
}

function reload() {
  window.location.reload();
}

export function RouteError({ error, reset }: Pick<ErrorComponentProps, 'error' | 'reset'>) {
  const { t } = useLingui();
  const retryKey = error instanceof RouteModuleError ? error.retryKey : undefined;
  useEffect(() => {
    if (!retryKey || !navigator.onLine) return;
    try {
      if (sessionStorage.getItem(retryKey)) return;
      sessionStorage.setItem(retryKey, '1');
    } catch {
      // Without a guard that survives reload, leave the retry to the button.
      return;
    }
    reload();
  }, [retryKey]);

  return (
    <Page title={t`Something went wrong`}>
      <LocalizedQueryError
        title={t`Couldn’t open this page`}
        error={error instanceof Error ? error : new Error(String(error))}
        retry={retryKey ? reload : reset}
      />
    </Page>
  );
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    return this.state.error ? (
      <RouteError error={this.state.error} reset={reload} />
    ) : (
      this.props.children
    );
  }
}
