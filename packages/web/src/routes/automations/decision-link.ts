/** The decision page for a saved setup, or for a draft made outside one. */
export function decisionLink(
  requestId: string | undefined,
  draft: { id: string; kind: 'job' | 'voice' | 'build'; proposal?: string },
) {
  const { id, ...search } = draft;
  return {
    to: '/automations/decide/$requestId' as const,
    params: { requestId: requestId ?? id },
    search: requestId ? {} : search,
  };
}
