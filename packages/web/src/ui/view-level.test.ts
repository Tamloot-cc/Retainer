import { describe, expect, it } from 'vitest';
import { nextViewLevel } from './view-level.js';

describe('nextViewLevel', () => {
  it('steps Simple → Standard → Agent and back to Simple', () => {
    expect(nextViewLevel('simple')).toBe('off');
    expect(nextViewLevel('off')).toBe('agent');
    expect(nextViewLevel('agent')).toBe('simple');
  });
});
