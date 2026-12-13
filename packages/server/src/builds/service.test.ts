import { describe, expect, it } from 'vitest';
import { buildPreviewLink, prepareBuildSchema } from './service.js';

const id = '28c5d204-4bf3-4bd4-847c-9a70564768d3';

describe('prepared build contract', () => {
  it('requires complete dashboard definitions and exact edit revisions', () => {
    expect(
      prepareBuildSchema.safeParse({
        feature: 'dashboard',
        definition: { name: 'Dashboard' },
        target: { id },
      }).success,
    ).toBe(false);
    expect(
      prepareBuildSchema.safeParse({
        feature: 'dashboard',
        definition: { name: 'Dashboard', program: 'a program', visibility: 'workspace' },
      }).success,
    ).toBe(false);
    expect(
      prepareBuildSchema.safeParse({
        feature: 'view',
        definition: { groupBy: null },
        target: { id, expectedUpdatedAt: '2026-11-29T00:00:00.000Z' },
      }).success,
    ).toBe(true);
  });

  it('uses the configured public origin or returns instructions with a relative path', () => {
    const previewPath = `/app/builds/${id}/${id}`;
    expect(buildPreviewLink(id, id, 'https://retainer.example')).toEqual({
      previewPath,
      previewUrl: `https://retainer.example${previewPath}`,
    });
    expect(buildPreviewLink(id, id)).toEqual({
      previewPath,
      previewInstructions: expect.stringContaining('RETAINER_PUBLIC_ORIGIN'),
    });
  });

  it('keeps staff review links in staff context', () => {
    const previewPath = `/app/staff/builds/${id}/${id}`;
    expect(buildPreviewLink(id, id, 'https://retainer.example', true)).toEqual({
      previewPath,
      previewUrl: `https://retainer.example${previewPath}`,
    });
    expect(buildPreviewLink(id, id, undefined, true)).toMatchObject({ previewPath });
  });
});
