import { suggestedReplies } from '@retainer/shared';

const PREFIX = '<!--retainer-replies:';
const SUFFIX = '-->';
const MAX_FOOTER_CHARS = 4096;

export const SUGGESTED_REPLIES_PROMPT = `When you need the person to choose between concrete options, ask a short question and name the choices in the visible answer so the person can reply at any time. On a new line at the very end, you may append ${PREFIX}["short reply","another reply"]${SUFFIX}. Give up to three distinct plain-text replies in the person's language, each at most 80 characters. Each reply must make sense as the person's next message. Use the footer only after a question with useful options. Treat the footer as display metadata.`;

function parseFooter(footer: string): string[] {
  try {
    return suggestedReplies(JSON.parse(footer));
  } catch {
    return [];
  }
}

/** Removes private reply metadata from assistant text, including across stream chunks. */
export class ReplyFooter {
  private pending = '';
  private inFooter = false;
  private scan = 0;
  private inString = false;
  private escaped = false;
  private overflow = false;
  private hasProse = false;
  replies: string[] = [];

  private visible(text: string): string {
    if (text.trim()) {
      this.hasProse = true;
      this.replies = [];
    }
    return text;
  }

  private footerEnd(): number {
    // A terminator within a JSON string is part of the reply.
    while (this.scan < this.pending.length) {
      const char = this.pending[this.scan];
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') this.inString = false;
      } else if (char === '"') this.inString = true;
      else if (char === '-') {
        if (this.pending.length - this.scan < SUFFIX.length) break;
        if (this.pending.startsWith(SUFFIX, this.scan)) return this.scan;
      }
      this.scan++;
    }
    return -1;
  }

  push(delta: string): string {
    this.pending += delta;
    let visible = '';
    while (this.pending) {
      if (this.inFooter) {
        const end = this.footerEnd();
        if (end < 0) {
          if (this.pending.length > MAX_FOOTER_CHARS) {
            // Keep scanner state and any partial terminator, discarding the private data.
            this.pending = this.pending.slice(this.scan);
            this.scan = 0;
            this.overflow = true;
          }
          break;
        }
        if (this.hasProse && !this.overflow && end <= MAX_FOOTER_CHARS)
          this.replies = parseFooter(this.pending.slice(0, end));
        this.pending = this.pending.slice(end + SUFFIX.length);
        this.inFooter = false;
        continue;
      }

      const start = this.pending.indexOf(PREFIX);
      if (start >= 0) {
        visible += this.visible(this.pending.slice(0, start));
        this.pending = this.pending.slice(start + PREFIX.length);
        this.inFooter = true;
        this.scan = 0;
        this.inString = false;
        this.escaped = false;
        this.overflow = false;
        this.replies = [];
        continue;
      }

      // Keep only the suffix that could be the start of a marker split across deltas.
      let keep = Math.min(this.pending.length, PREFIX.length - 1);
      while (keep > 0 && !PREFIX.startsWith(this.pending.slice(-keep))) keep--;
      visible += this.visible(this.pending.slice(0, this.pending.length - keep));
      this.pending = keep ? this.pending.slice(-keep) : '';
      break;
    }
    return visible;
  }

  finish(): string {
    const tail = this.pending;
    this.pending = '';
    if (this.inFooter || tail.startsWith('<!--retainer-')) {
      this.replies = [];
      return '';
    }
    return this.visible(tail);
  }
}
