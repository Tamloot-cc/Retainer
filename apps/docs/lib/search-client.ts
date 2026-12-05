import { type StaticOptions, staticClient } from 'fumadocs-core/search/client/orama-static';

export function docsSearchClient(options: StaticOptions) {
  const client = staticClient(options);
  return {
    async search(query: string) {
      const results = await client.search(query);
      const operation = query.trim().replace(/\s+/g, ' ').toUpperCase();
      if (!/^(GET|POST|PUT|PATCH|DELETE) \/V1\//.test(operation)) return results;
      // The text index can rank routes sharing the same last segment above a literal match.
      const exact = results.findIndex(
        (result) =>
          result.type === 'page' && result.content.toUpperCase().startsWith(`${operation} · `),
      );
      if (exact <= 0) return results;
      // Keep the matching page and its sections together when moving them ahead of fuzzy hits.
      const nextPage = results.findIndex((result, idx) => idx > exact && result.type === 'page');
      const end = nextPage < 0 ? results.length : nextPage;
      return [...results.slice(exact, end), ...results.slice(0, exact), ...results.slice(end)];
    },
  };
}
