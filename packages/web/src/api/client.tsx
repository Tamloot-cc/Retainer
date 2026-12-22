import { RetainerClient } from '@retainer/sdk';
import type {
  MemberPage,
  SchemaDescription,
  Scope,
  Session,
  SimpleSidebarSelection,
  SimpleSidebarSettings,
} from '@retainer/shared';
import { createContext, useContext } from 'react';
import { updatingFetch } from './maintenance.js';

async function errorCode(response: Response): Promise<unknown> {
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  return (body as { error?: { code?: unknown } } | null)?.error?.code;
}
let sessionEpoch = 0;
let sessionRequests = new AbortController();
export function resetSessionTransport() {
  sessionEpoch++;
  sessionRequests.abort();
  sessionRequests = new AbortController();
}
export type WhatsAppAttempt = {
  id: string;
  state: 'pending' | 'accepted' | 'failed' | 'unconfirmed' | 'acknowledged';
  text?: string;
  reason?: string;
};
type WhatsAppConnection = {
  id: string;
  state:
    | 'setup'
    | 'verified'
    | 'paused'
    | 'binding'
    | 'active'
    | 'attention'
    | 'cleanup'
    | 'expired';
  business: string | null;
  replies: boolean;
  history: 'unavailable' | 'new_only';
  syncIssue: 'subscription' | 'stalled' | 'coverage' | null;
};
type WhatsAppSettings = {
  available: boolean;
  registrationId: string | null;
  bindingError: boolean;
  connection: WhatsAppConnection | null;
};
type WhatsAppReply = {
  business: string;
  recipient: string;
  consent: 'needed' | 'opted_in' | 'withdrawn';
  open: boolean;
  reason: string | null;
  reasonCode?:
    | 'recipient_unlinked'
    | 'business_disconnected'
    | 'replies_disabled'
    | 'window_closed'
    | 'consent_required'
    | null;
  attempts: WhatsAppAttempt[];
  unresolved?: boolean;
  acknowledgeableSendId?: string | null;
};

export type AgentWhatsAppStatus =
  | { available: false }
  | {
      available: true;
      connected: boolean;
      connectedElsewhere: boolean;
      masked: string | null;
      blocked: boolean;
      replaced: boolean;
      chatUrl: string | null;
    };

class WebClient extends RetainerClient {
  /** People who can use this workspace, or with `former`, who left and still hold records. */
  workspaceMembers(
    params: { former?: boolean; object?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return this.get<MemberPage>('/v1/members', params, signal);
  }

  simpleSidebar(signal?: AbortSignal) {
    return this.get<SimpleSidebarSettings>('/v1/workspace/simple-sidebar', {}, signal);
  }

  setSimpleSidebar(selection: SimpleSidebarSelection) {
    return this.send<SimpleSidebarSettings>('PUT', '/v1/workspace/simple-sidebar', selection);
  }

  featureActivity(event: unknown) {
    return this.request<void>('/v1/feature-activity', {
      method: 'POST',
      body: JSON.stringify(event),
      priority: 'low',
      keepalive: true,
    });
  }

  agentWhatsApp(signal?: AbortSignal) {
    return this.get<AgentWhatsAppStatus>('/v1/agent/whatsapp', {}, signal);
  }

  sendAgentWhatsAppCode(phone: string) {
    return this.send<void>('POST', '/v1/agent/whatsapp/code', { phone });
  }

  verifyAgentWhatsAppCode(code: string) {
    return this.send<void>('POST', '/v1/agent/whatsapp/verify', { code });
  }

  switchAgentWhatsApp(workspaceId: string) {
    return this.send<void>('POST', '/v1/agent/whatsapp/switch', { workspaceId });
  }

  disconnectAgentWhatsApp() {
    return this.send<void>('DELETE', '/v1/agent/whatsapp');
  }

  agentWhatsAppMembers(signal?: AbortSignal) {
    return this.get<{
      links: { userId: string; masked: string; lastUsedAt: string }[];
      blocked: string[];
    }>('/v1/agent/whatsapp/members', {}, signal);
  }

  blockAgentWhatsApp(userId: string, blocked: boolean) {
    return this.send<void>('PUT', `/v1/agent/whatsapp/members/${encodeURIComponent(userId)}`, {
      blocked,
    });
  }

  whatsApp(signal?: AbortSignal) {
    return this.get<WhatsAppSettings>('/v1/whatsapp', {}, signal);
  }

  whatsAppSetup() {
    return this.send<{ url: string }>('POST', '/v1/whatsapp/setup', { history: false });
  }

  whatsAppRecover() {
    return this.send<{ url: string }>('POST', '/v1/whatsapp/recover');
  }

  whatsAppVerify() {
    return this.send<WhatsAppConnection | null>('POST', '/v1/whatsapp/verify');
  }

  whatsAppReplies(enabled: boolean) {
    return this.send('PATCH', '/v1/whatsapp/replies', { enabled });
  }

  whatsAppDisconnect() {
    return this.send('DELETE', '/v1/whatsapp');
  }

  whatsAppReply(id: string, signal?: AbortSignal) {
    return this.get<WhatsAppReply>(`/v1/whatsapp/conversations/${id}`, {}, signal);
  }

  whatsAppSend(id: string, text: string, requestId: string) {
    return this.send<WhatsAppAttempt>('POST', `/v1/whatsapp/conversations/${id}/send`, {
      text,
      requestId,
    });
  }

  whatsAppAcknowledgeSend(id: string, requestId: string) {
    return this.send<{ acknowledged: boolean }>(
      'POST',
      `/v1/whatsapp/conversations/${id}/acknowledge-send`,
      { requestId },
    );
  }

  whatsAppConsent(id: string, input: { affirmative: boolean; evidence: string; givenAt: string }) {
    return this.send('POST', `/v1/whatsapp/conversations/${id}/consent`, input);
  }
}

const makeClient = (workspace?: string, staffGrant?: string) =>
  new WebClient({
    baseUrl: window.location.origin,
    credentials: 'include',
    ...(workspace ? { workspace } : {}),
    fetch: async (input, init) => {
      const epoch = sessionEpoch;
      if (staffGrant) {
        const headers = new Headers(init?.headers);
        headers.set('X-Retainer-Platform-Admin', staffGrant);
        init = { ...init, headers };
      }
      init = {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, sessionRequests.signal])
          : sessionRequests.signal,
      };
      let response = await updatingFetch(input, init);
      if (
        staffGrant &&
        response.status === 404 &&
        (await errorCode(response)) === 'platform_access_lost'
      ) {
        window.dispatchEvent(new Event('retainer:platform-access-lost'));
        return response;
      }
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      // POST reads take a body: queries, totals and delete impact.
      const read =
        !init?.method ||
        init.method === 'GET' ||
        /\/(query|aggregate|delete-impact)$/.test(url.pathname);
      // A 404 may mean the cached schema names an object that no longer exists;
      // a deleted record is a plain answer, so it skips the schema refresh.
      if (
        response.status === 404 &&
        read &&
        url.pathname.startsWith('/v1/') &&
        url.pathname !== '/v1/schema' &&
        (await errorCode(response)) !== 'record_deleted'
      ) {
        const refreshed = await api.schema(init?.signal ?? undefined);
        if (epoch !== sessionEpoch)
          throw new DOMException('Previous session response discarded', 'AbortError');
        window.dispatchEvent(new CustomEvent('retainer:schema-refreshed', { detail: refreshed }));
        response = await updatingFetch(input, init);
      }
      if (epoch !== sessionEpoch)
        throw new DOMException('Previous session response discarded', 'AbortError');
      return response;
    },
    onUnauthorized: () => window.dispatchEvent(new Event('retainer:unauthorized')),
  });
/** The API client; in accounts mode, `openWorkspace` names the workspace it talks to. */
export let api = makeClient();
/** Accounts mode: send every request to this workspace (`X-Retainer-Workspace`). */
export function openWorkspace(id: string, staffGrant?: string) {
  api = makeClient(id, staffGrant);
}
export const WorkspaceContext = createContext<{
  session: Session;
  schema: SchemaDescription;
  staff?: boolean;
  accounts?: boolean;
} | null>(null);
export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('Missing workspace');
  return value;
}
export function canMutate(session: Session, scope: Scope = 'write') {
  return (
    session.actor.type === 'user' &&
    (session.scopes.includes('admin') || session.scopes.includes(scope))
  );
}
export function hasScope(session: Session, scope: Scope) {
  return session.scopes.includes('admin') || session.scopes.includes(scope);
}

export const AuthContext = createContext<{ session: Session; signOut: () => void } | null>(null);
export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('Missing session');
  return value;
}
