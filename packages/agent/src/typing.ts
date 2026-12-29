/** WhatsApp drops a typing indicator after 25 seconds, so it is asked for again before that. */
const TYPING_INTERVAL_MS = 20_000;

/** Shows typing for as long as the work runs. A failed request never affects the work. */
export async function whileTyping<T>(
  request: () => Promise<void>,
  work: () => Promise<T>,
  intervalMs = TYPING_INTERVAL_MS,
): Promise<T> {
  const show = () => request().catch(() => {});
  let typing = show();
  const timer = setInterval(() => {
    typing = show();
  }, intervalMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
    // A late typing request would show typing again after the answer.
    await typing;
  }
}
