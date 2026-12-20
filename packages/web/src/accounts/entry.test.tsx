import { RetainerApiError } from '@retainer/sdk';
import type { SchemaChange } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Account } from '../api/account.js';
import { api } from '../api/client.js';
import { SignIn } from '../auth/sign-in.js';
import { UiLanguageContext } from '../locales/context.js';
import { createUiI18n } from '../locales/i18n.js';
import { isolatedName, renderLocalized } from '../test-render.js';
import { entryFailure, entryMessages } from './entry-errors.js';
import { localizedWorkspaceRole, signInError } from './format.js';
import { WorkspaceSetup } from './onboarding.js';
import { NoAccess, welcomeTitle } from './screens.js';

const account: Account = {
  user: { id: 'dana', name: 'דנה Levi', email: 'dana@example.test', uiLanguage: null },
  organizations: [
    {
      id: 'org',
      name: 'Acme',
      role: 'member',
      workspaces: [
        { id: 'workspace', slug: 'workspace-slug', name: 'דנה Levi · Acme Q4', role: 'viewer' },
      ],
    },
  ],
  invitations: [],
  providers: ['google'],
};

describe('shell entry translations', () => {
  it('keeps the key sign-in form mounted as language changes', () => {
    const { i18n } = renderLocalized(<SignIn onSession={() => {}} />);
    const input = screen.getByLabelText('Personal API key', { exact: true });
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    act(() => i18n.activate('he'));
    expect(screen.getByLabelText('מפתח API אישי', { exact: true })).toBe(input);
    expect(screen.getByRole('button', { name: 'כניסה' })).toBeTruthy();
    expect(input.getAttribute('dir')).toBe('ltr');
  });

  it('keeps the workspace name and destination identical as the access screen changes language', () => {
    const { i18n } = renderLocalized(<NoAccess account={account} />);
    const link = screen.getByRole('link', { name: 'דנה Levi · Acme Q4' });
    expect(screen.getByRole('heading', { name: "You can't open this workspace" })).toBeTruthy();
    act(() => i18n.activate('he'));
    expect(
      screen.getByRole('heading', { name: 'אין אפשרות לפתוח את סביבת העבודה הזו' }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'דנה Levi · Acme Q4' })).toBe(link);
    expect(link.getAttribute('href')).toBe('/app/w/workspace-slug/');
    expect(welcomeTitle(account, i18n, true)).toBe(`איזה כיף שהגעת, ${isolatedName('דנה')}`);
    expect(localizedWorkspaceRole(i18n, 'viewer')).toBe(
      'צופה: ניתן לראות את כל המידע בסביבת העבודה',
    );
  });

  it('gives localized recovery for a provider callback and an unknown write outcome', () => {
    const i18n = createUiI18n('he');
    expect(signInError('email_not_verified', i18n)).toContain('אין לחשבון הזה כתובת דוא״ל מאומתת');
    const failure = {
      error: new Error('internal diagnostic'),
      message: entryMessages.createWorkspace,
    };
    expect(entryFailure(i18n, true, failure)).toBe(
      'לא ניתן לוודא שסביבת העבודה נוצרה. יש לרענן את הדף ולבדוק זאת לפני יצירת סביבה נוספת.',
    );
    expect(entryFailure(i18n, false, failure)).toBe('internal diagnostic');
    expect(
      entryFailure(i18n, true, {
        ...failure,
        error: new RetainerApiError(401, 'unauthorized', 'raw'),
      }),
    ).toBe('יש להתחבר כדי להמשיך.');
  });

  it('distinguishes denied writes, validation failures and organization limits', () => {
    const i18n = createUiI18n('he');
    const show = (
      message: typeof entryMessages.createWorkspace,
      status: number,
      code: string,
      details?: Record<string, unknown>,
    ) =>
      entryFailure(i18n, true, {
        message,
        error: new RetainerApiError(status, code, 'raw', details),
      });
    expect(show(entryMessages.createWorkspace, 403, 'forbidden')).toBe(
      'כדי ליצור סביבות עבודה יש לפנות לבעלי הארגון או למנהל הארגון.',
    );
    expect(show(entryMessages.acceptInvitation, 403, 'forbidden')).toBe(
      'יש להתחבר באמצעות החשבון של כתובת הדוא״ל שהוזמנה כדי לקבל את ההזמנה.',
    );
    expect(
      show(entryMessages.createWorkspace, 409, 'limit_reached', { kind: 'workspaces' }),
    ).toContain('מגבלת סביבות העבודה');
    expect(
      show(entryMessages.acceptInvitation, 409, 'limit_reached', { kind: 'members' }),
    ).toContain('מגבלת החברים');
    expect(show(entryMessages.renameWorkspace, 400, 'invalid_request')).toBe(
      'השם לא נשמר. יש להזין שם תקף לסביבת העבודה.',
    );
  });

  it('shows the localized failed-decision recovery and preserves the diagnostic for inspection', async () => {
    const proposal: SchemaChange = {
      id: 'proposal',
      status: 'proposed',
      request: [],
      operations: [],
      isDestructive: false,
      reason: null,
      requestedBy: { type: 'agent', id: 'agent', name: 'Agent fixture' },
      decidedBy: null,
      appliedVersion: null,
      error: null,
      createdAt: '2026-12-20T00:00:00Z',
      decidedAt: null,
    };
    const list = vi
      .spyOn(api, 'schemaChanges')
      .mockResolvedValue({ changes: [proposal], total: 1, nextCursor: null });
    const decide = vi.spyOn(api, 'decideSchemaChange').mockResolvedValue({
      status: 'failed',
      change: { ...proposal, status: 'failed', error: 'Synthetic schema diagnostic' },
      schemaVersion: 1,
    });
    try {
      const org = account.organizations[0];
      if (!org?.workspaces[0]) throw new Error('Missing fixture workspace');
      const workspace = { ...org.workspaces[0], role: 'admin' as const };
      renderLocalized(
        <QueryClientProvider client={new QueryClient()}>
          <UiLanguageContext.Provider value={{ preview: true, locale: 'he', apply: () => {} }}>
            <WorkspaceSetup
              state={{ account, organization: org, workspace }}
              onApplied={() => {}}
            />
          </UiLanguageContext.Provider>
        </QueryClientProvider>,
        { locale: 'he' },
      );
      await userEvent.click(await screen.findByRole('button', { name: 'אישור' }));
      expect(decide).toHaveBeenCalledWith('proposal', 'approve');
      expect(
        await screen.findByText('לא ניתן להחיל את מבנה הנתונים. כדאי לבדוק את ההצעה עם הסוכן שלך.'),
      ).toBeTruthy();
      const disclosure = screen.getByText('פרטים').closest('details');
      expect(disclosure?.open).toBe(false);
      await userEvent.click(screen.getByText('פרטים'));
      expect(disclosure?.open).toBe(true);
      expect(screen.getByText('Synthetic schema diagnostic')).toBeTruthy();
    } finally {
      list.mockRestore();
      decide.mockRestore();
    }
  });
});
