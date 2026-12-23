import type { ExtensionInstallInput } from '@retainer/extension';
import { type InboxAddressCheck, RESEND_INBOX_REGISTRATION_ID } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { slugify } from '../workspaces/workspaces.js';

/**
 * The address a workspace chooses when it installs Resend Inbox
 * (docs/specs/extensions-resend-inbox.md §11). Retainer keeps its own claims
 * because the API server never holds the Resend key; Resend has the final say
 * when setup creates the inbox.
 */

const CHECKS_PER_MINUTE = 30;
const CHECK_PATH = 'GET /v1/extensions/resend-inbox/address?name=<name>';
const FORMAT =
  'a name is 3 to 64 characters: a-z, 0-9, and single "." or "-" between them, such as acme or acme-clinic';

/** Names that would confuse or mislead on a shared domain, without "." and "-". Never affects a claimed name. */
export const BLOCKED_INBOX_NAMES: ReadonlySet<string> = new Set(
  [
    // Mail system and RFC 2142 roles
    `
    postmaster hostmaster webmaster mailerdaemon mailer daemon abuse noc security usenet news uucp
    ftp www mail email smtp imap pop pop3 mx dns spf dkim dmarc bounce bounces returnpath listserv
    majordomo mailinglist list lists owner request subscribe unsubscribe optout optin spam phishing
    junk quarantine noreply donotreply dontreply notreply nobody null undefined void none unknown
    anonymous autoreply autoresponder automated
    `,
    // Administration and access
    `
    admin admins administrator administration sysadmin sysop system systems root superuser
    superadmin su sudo operator operators moderator mod mods staff employee employees official
    verified verify verification validate validation auth authentication authorize oauth sso saml
    login logon signin signup signout logout register registration password passwords passwd
    passcode reset recover recovery unlock activate activation confirm confirmation account
    accounts myaccount user users username member members guest identity id mfa otp 2fa token
    tokens key keys apikey secret secrets credential credentials session
    `,
    // Support and company roles
    `
    support supportteam help helpdesk helpcenter service services customerservice customersupport
    customercare customer customers care success desk servicedesk it itsupport itdepartment
    techsupport tech technical engineering dev developer developers devops ops operations infra
    infrastructure contact contactus info information hello hi hey welcome team teams office
    reception frontdesk feedback survey complaints sales presales marketing growth partner partners
    partnership partnerships affiliate affiliates press media pr publicrelations investor investors
    ir hr humanresources people jobs job careers career recruiting recruitment hiring talent ceo
    cfo cto coo cmo cio ciso chairman president founder founders cofounder director manager
    management executive board secretary company corporate enterprise headquarters hq
    `,
    // Money
    `
    billing invoice invoices invoicing receipt receipts payment payments pay payroll payout payouts
    refund refunds chargeback chargebacks finance financial accounting accountant accountspayable
    accountsreceivable treasury tax taxes vat bank banking wire wiretransfer transfer transfers
    credit creditcard debit card cards loan loans insurance order orders purchase purchases
    purchasing procurement subscription subscriptions renewal renewals checkout wallet crypto
    bitcoin donate donations prize winner lottery giftcard giftcards
    `,
    // Legal, safety and government
    `
    legal law lawyer compliance privacy gdpr dpo dataprotection hipaa copyright dmca trademark ip
    terms tos policy audit auditor fraud antifraud risk trust trustandsafety safety incident
    incidents cert csirt soc emergency alert alerts urgent warning notice police court government
    gov irs fbi interpol ministry health healthcare taxauthority customs embassy immigration
    `,
    // Product, automation and infrastructure
    `
    api apis app apps web website site blog docs documentation status statuspage notification
    notifications notify notifier reminder reminders update updates announcement announcements
    newsletter digest report reports calendar meeting meetings invite invites invitation
    invitations inbox outbox sent draft drafts archive trash message messages chat agent agents
    assistant ai bot bots robot automation automations worker cron webhook webhooks callback
    integration integrations extension extensions workspace workspaces organization org tenant
    dashboard console portal server servers host hosting domain domains network vpn proxy gateway
    cdn cloud backup backups database db monitor monitoring logs log error errors debug internal
    private public localhost local
    `,
    // Placeholders and tests
    `
    test tests testing tester demo sample example examples default temp tmp dummy placeholder foo
    bar foobar asdf qwerty abc abc123 sandbox staging stage production prod development beta alpha
    preview canary name yourname firstname lastname me you everyone everybody all allstaff
    `,
    // Often impersonated: technology and delivery
    `
    google gmail googleworkspace youtube android microsoft office365 outlook hotmail windows azure
    onedrive sharepoint linkedin github gitlab apple icloud itunes appstore amazon aws primevideo
    meta facebook instagram whatsapp messenger threads twitter tiktok snapchat telegram signal
    discord slack zoom dropbox docusign adobe salesforce hubspot shopify wix wordpress godaddy
    cloudflare vercel twilio sendgrid mailchimp resend stripe netflix spotify openai chatgpt
    anthropic claude gemini yahoo aol proton protonmail norton mcafee okta lastpass 1password dhl
    fedex ups usps royalmail ebay aliexpress temu booking airbnb uber israelpost
    `,
    // Often impersonated: money and public bodies
    `
    paypal venmo zelle cashapp wise revolut payoneer visa mastercard amex americanexpress discover
    westernunion moneygram coinbase binance kraken metamask chase jpmorgan bankofamerica wellsfargo
    citi citibank capitalone hsbc barclays santander goldmansachs morganstanley hapoalim
    bankhapoalim leumi bankleumi discount discountbank mizrahi mizrahitefahot fibi onezero isracard
    cal max bituachleumi nationalinsurance taxisrael govil clalit maccabi meuhedet leumit
    `,
  ].flatMap((group) => group.trim().split(/\s+/)),
);

export const validInboxName = (name: string) =>
  name.length >= 3 && name.length <= 64 && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(name);

export function blockedInboxName(name: string): boolean {
  const plain = name.replace(/[.-]/g, '');
  return (
    /^\d+$/.test(plain) ||
    /retainer|tamloot/.test(plain) ||
    BLOCKED_INBOX_NAMES.has(plain) ||
    BLOCKED_INBOX_NAMES.has(plain.replace(/\d+$/, ''))
  );
}

type Claim = { name: string; domain: string };
type Existing = { state: string; last_error: string | null };
type Settings = ExtensionInstallInput['settings'];

const addressOf = ({ name, domain }: Claim) => `${name}@${domain}`;
const unavailable = () =>
  new AppError(
    409,
    'address_unavailable',
    `This email address is not available. Choose another name; check one with ${CHECK_PATH}.`,
  );
const domainMissing = () =>
  new AppError(
    409,
    'domain_not_configured',
    'This server has no inbox domain. Its operator must set RESEND_INBOX_DOMAIN.',
  );

const invalidAddress = (domain: string) =>
  new AppError(
    422,
    'invalid_settings',
    `address must be <name>@${domain}, where ${FORMAT}. Check a name with ${CHECK_PATH}.`,
    { key: 'address' },
  );
export const missingSetting = (registration: string, key: string, domain: string | undefined) =>
  registration === RESEND_INBOX_REGISTRATION_ID && key === 'address'
    ? invalidAddress(domain ?? '<inbox domain>')
    : new AppError(422, 'invalid_settings', 'required setting missing', { key });

/** Resend refused the address, so no inbox of this workspace is behind it. */
export const addressTaken = (row: Existing | undefined) =>
  row?.last_error === 'address_taken' && ['setup_failed', 'disabled'].includes(row.state);

/** The settings with the address as it is stored: lowercase. */
export function inboxSettings<T extends Settings | undefined>(
  registration: string,
  settings: T,
): T {
  return registration === RESEND_INBOX_REGISTRATION_ID && typeof settings?.address === 'string'
    ? { ...settings, address: settings.address.trim().toLowerCase() }
    : settings;
}

async function currentClaim(tx: Tx): Promise<Claim | undefined> {
  // Row-level security leaves only this workspace's row.
  const [claim] = await tx<Claim[]>`select name, domain from resend_inbox_addresses`;
  return claim;
}

/**
 * Checks an address that settings carry, on every path that saves them (§11.3,
 * step 5). Returns the claim to make with `claimInboxAddress`, or undefined
 * when the workspace keeps the one it has. It never says that another workspace
 * holds a name: a preview is not rate-limited, so only the claim finds out.
 */
export async function planInboxAddress(
  tx: Tx,
  registration: string,
  settings: Settings,
  existing: Existing | undefined,
  domain: string | undefined,
): Promise<Claim | undefined> {
  // Every path has checked that a required setting is there; an upgrade supplies only new ones.
  if (registration !== RESEND_INBOX_REGISTRATION_ID || settings.address === undefined) return;
  const address = String(settings.address);
  const claim = await currentClaim(tx);
  if (claim && address === addressOf(claim)) return;
  if (claim && !addressTaken(existing))
    throw new AppError(
      409,
      'address_permanent',
      `This workspace's email address is ${addressOf(claim)} and can't be changed. Send that address.`,
      { address: addressOf(claim) },
    );
  if (!domain) throw domainMissing();
  const [name = '', host, ...rest] = address.split('@');
  if (host !== domain || rest.length || !validInboxName(name)) throw invalidAddress(domain);
  if (blockedInboxName(name)) throw unavailable();
  return { name, domain };
}

/** Makes the planned claim, replacing one Resend refused. Of two workspaces, the second waits and gets a 409. */
export async function claimInboxAddress(tx: Tx, workspaceId: string, claim: Claim | undefined) {
  if (!claim) return;
  await tx`delete from resend_inbox_addresses where workspace_id = ${workspaceId}`;
  const [claimed] = await tx`insert into resend_inbox_addresses (workspace_id, name, domain)
    values (${workspaceId}, ${claim.name}, ${claim.domain}) on conflict do nothing returning 1`;
  if (!claimed) throw unavailable();
}

/** Uninstalling after `address_taken`: the workspace never had the address, so its name is free again. */
export async function dropRefusedInboxAddress(
  tx: Tx,
  workspaceId: string,
  row: Existing & { id: string; registration_id: string },
) {
  if (row.registration_id !== RESEND_INBOX_REGISTRATION_ID || !addressTaken(row)) return;
  await tx`delete from resend_inbox_addresses where workspace_id = ${workspaceId}`;
  await tx`update extension_installations set settings = settings - 'address' where id = ${row.id}`;
}

/** Counts one check, in fixed one-minute windows like the workspace rate limit (http/rate-limit.ts). */
export async function countInboxAddressCheck(tx: Tx, caller: Caller) {
  const [row] = await tx<{ count: number; retry: number }[]>`
    insert into resend_inbox_address_checks as c (workspace_id, actor_id, window_start, count)
    values (${caller.workspaceId}, ${caller.userId ?? caller.person?.id ?? caller.actor.id}, date_trunc('minute', now()), 1)
    on conflict (workspace_id, actor_id) do update set
      count = case when c.window_start >= excluded.window_start then c.count + 1 else 1 end,
      window_start = greatest(c.window_start, excluded.window_start)
    returning count, greatest(1, ceil(extract(epoch from
      window_start + interval '1 minute' - clock_timestamp())))::int as retry`;
  if (!row || row.count <= CHECKS_PER_MINUTE) return;
  throw new AppError(
    429,
    'rate_limited',
    `You can check ${CHECKS_PER_MINUTE} addresses a minute. Try again in ${row.retry} seconds.`,
    { limit: CHECKS_PER_MINUTE, windowSeconds: 60, retryAfter: row.retry },
  );
}

/**
 * Whether a name is free here. Without one, the suggestion: the address the
 * workspace holds, else its name as a slug, else null. Taken and blocked names
 * get the same answer.
 */
export async function checkInboxAddress(
  tx: Tx,
  workspaceId: string,
  domain: string | undefined,
  requested: string | undefined,
): Promise<InboxAddressCheck> {
  if (!domain) throw domainMissing();
  const claim = await currentClaim(tx);
  const [existing] = await tx<Existing[]>`select state, last_error from extension_installations
    where registration_id = ${RESEND_INBOX_REGISTRATION_ID}`;
  const free = async (name: string) => {
    if (name === claim?.name) return !addressTaken(existing);
    if (blockedInboxName(name)) return false;
    const [row] = await tx<
      { taken: boolean }[]
    >`select retainer_resend_inbox_name_taken(${name}) as taken`;
    return row?.taken === false;
  };
  if (requested === undefined) {
    if (claim && !addressTaken(existing))
      return { domain: claim.domain, address: addressOf(claim), available: true };
    const [workspace] = await tx<
      { name: string }[]
    >`select name from workspaces where id = ${workspaceId}`;
    const name = slugify(workspace?.name ?? '').replace(/-+$/, '');
    return validInboxName(name) && (await free(name))
      ? { domain, address: addressOf({ name, domain }), available: true }
      : { domain, address: null, available: false };
  }
  const name = requested.trim().toLowerCase();
  if (!validInboxName(name))
    return { domain, address: null, available: false, reason: 'invalid', message: FORMAT };
  const available = await free(name);
  return {
    domain,
    address: addressOf({ name, domain }),
    available,
    ...(available ? {} : { reason: 'unavailable' as const }),
  };
}
