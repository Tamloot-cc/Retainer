import type { Messages } from '@lingui/core';

const catalogs = import.meta.glob<{ messages: Messages }>('./*/he/messages.po', { eager: true });

export const hebrewMessages: Messages = Object.assign(
  {},
  ...Object.values(catalogs).map(({ messages }) => messages),
);
