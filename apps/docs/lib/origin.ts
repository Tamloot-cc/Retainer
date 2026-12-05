/** Where the docs are published; RETAINER_DOCS_ORIGIN overrides it for another copy. */
export const docsOrigin = new URL(
  process.env.RETAINER_DOCS_ORIGIN ?? 'https://docs.retainer.tamloot.cc',
).origin;
