import { describe, expect, it } from 'vitest';
import { blockLayout } from './block-layout.js';

describe('card text by size', () => {
  it('shows the title, then the start, then lines and the range as cards grow', () => {
    expect(blockLayout(20, 150)).toMatchObject({ size: 'xs', showTime: false, titleLines: 1 });
    expect(blockLayout(24, 150)).toMatchObject({ size: 'sm', showTime: true });
    expect(blockLayout(48, 150)).toMatchObject({ size: 'lg', showTime: true, titleLines: 1 });
    expect(blockLayout(80, 150)).toMatchObject({ size: 'lg', showTime: true, titleLines: 3 });
    expect(blockLayout(400, 150).titleLines).toBe(3);
  });

  it('drops the time on a narrow card so the title keeps the room', () => {
    expect(blockLayout(24, 80)).toMatchObject({ narrow: true, showTime: false });
    expect(blockLayout(80, 80)).toMatchObject({ narrow: true, showTime: false, titleLines: 4 });
  });
});
