import type { FileMetadata, FileStorage } from './contract.js';

/** Opens a stored object from this server, as a stream of its bytes. */
export async function openObject(
  storage: FileStorage,
  key: string,
  metadata: FileMetadata,
): Promise<ReadableStream<Uint8Array>> {
  const { url, headers } = await storage.download(key, metadata, 'control');
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('file storage unavailable');
  }
  return response.body;
}
