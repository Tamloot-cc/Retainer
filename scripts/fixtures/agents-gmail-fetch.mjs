// This module is preloaded only by the disposable Compose acceptance test.
const origin = new URL(process.env.AGENTS_FIXTURE_COMPOSIO_ORIGIN);
const transport = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== 'https://backend.composio.dev') return transport(input, init);
  return transport(new URL(url.pathname + url.search, origin), init);
};
