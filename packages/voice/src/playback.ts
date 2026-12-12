/** Speech that starts this close to the end of a reply answers it, and cuts off nothing that matters. */
const TAIL_MS = 500;

/** The reply a person talked over, and how much of it they heard. */
export type CutOff = { item: string | undefined; playedMs: number };

/** Follows how much of the model's audio the person has heard. */
export class Playback {
  private item: string | undefined;
  private start = 0;
  private ms = 0;

  add(ms: number, item?: string) {
    if (this.ms === 0 || item !== this.item) {
      this.start = Math.max(Date.now(), this.start + this.ms);
      this.ms = 0;
      this.item = item;
    }
    this.ms += ms;
  }

  /**
   * Stops playback. Returns nothing when the reply was already heard: the model
   * forgets the words of a reply it is told was cut off, and then says it again.
   */
  clear(): CutOff | undefined {
    const { item, ms } = this;
    const playedMs = Math.floor(Math.max(0, Math.min(ms, Date.now() - this.start)));
    this.item = undefined;
    this.start = 0;
    this.ms = 0;
    return ms - playedMs > TAIL_MS ? { item, playedMs } : undefined;
  }
}
