/**
 * A page link's address is a key to the page, so it goes only to whoever asked
 * for the link and into the message that delivers it (shared-agent-capabilities §4).
 */
export const pageAddress = (origin: string, token: string) => `${origin}/p/${token}`;

const address = /(https?:\/\/[^\s/]+\/p\/)[\w-]{43}(?![\w-])/g;

/** The same text with the key of any page address taken out. */
export const withoutPageAddresses = (text: string) => text.replace(address, '$1…');

/** A template that ends a link takes the key alone, as one of its variables. */
export const withoutPageKeys = (variables: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [
      name,
      typeof value === 'string' && /^[\w-]{43}$/.test(value) ? '…' : value,
    ]),
  );
