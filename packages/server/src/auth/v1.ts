import type { Hono } from 'hono';
import type { Sql } from '../db/client.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import type { AppEnv } from '../http/response.js';
import { admitCliRoutes } from './cli-routes.js';
import { authenticate } from './middleware.js';
import {
  cliOAuthSettings,
  installationOAuthSettings,
  recorderOAuthSettings,
} from './oauth-token.js';
import { admitRecorderRoutes } from './recorder-routes.js';

/**
 * Who `/v1` lets in, and what a CLI or recorder login may reach. The API and
 * the extension control app, which answers `/v1/extensions` on its own on the
 * hosted service, both use this, so a credential works the same on either.
 */
export function authenticateV1(
  v1: Hono<AppEnv>,
  sql: Sql,
  options: {
    publicOrigin?: string | undefined;
    accountsSecret?: string | undefined;
    platformAdmin: boolean;
    runTokens?: RunTokens | undefined;
  },
) {
  const { publicOrigin, accountsSecret } = options;
  v1.use(
    '*',
    authenticate(sql, {
      ...options,
      installationKeys: !accountsSecret,
      oauth:
        accountsSecret && publicOrigin
          ? [
              installationOAuthSettings(publicOrigin),
              cliOAuthSettings(publicOrigin),
              recorderOAuthSettings(publicOrigin),
            ]
          : undefined,
    }),
  );
  v1.use('*', admitCliRoutes());
  v1.use('*', admitRecorderRoutes());
}
