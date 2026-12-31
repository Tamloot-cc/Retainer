/**
 * A page link's address is a key to the page, so it goes only to whoever asked
 * for the link and into the message that delivers it (shared-agent-capabilities §4).
 */
export const pageAddress = (origin: string, token: string) => `${origin}/p/${token}`;

const address = /(https?:\/\/[^\s/]+\/p\/)[\w-]{43}(?![\w-])/g;

/** The same text with the key of any page address taken out. */
export const withoutPageAddresses = (text: string) => text.replace(address, '$1…');

/** Any value as a log may show it: with neither an address nor the key alone, which a template takes. */
export const withoutPageKeys = (value: unknown): unknown =>
  JSON.parse(withoutPageAddresses(JSON.stringify(value ?? null)), (_name, part) =>
    typeof part === 'string' && /^[\w-]{43}$/.test(part) ? '…' : part,
  );
