import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CALENDAR_COLORS, CATEGORY_COLORS } from './colors.js';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../palette.css'), 'utf8');

const roots = [...css.matchAll(/:root(?:\.dark)?\s*\{([^}]+)\}/g)].map((match) =>
  Object.fromEntries(
    [
      ...(match[1] ?? '').matchAll(
        /(--[\w-]+):\s*(#[\da-f]+|var\(--[\w-]+\)|color-mix\([^;]+\));/gi,
      ),
    ].map((token) => [token[1], token[2]]),
  ),
);
const channels = (hex: string) =>
  (hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1))
    .match(/../g)
    ?.map((part) => Number.parseInt(part, 16)) ?? [];

function luminance(hex: string) {
  const [red = 0, green = 0, blue = 0] = channels(hex).map((part) => {
    const value = part / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}
function resolveColor(tokens: Record<string, string>, name: string): string {
  const value = tokens[name];
  if (!value) throw new Error(`Missing contrast token: ${name}`);
  const mixed = value.match(/^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, var\((--[\w-]+)\)\)$/);
  if (mixed) {
    const [, a = '', share, b = ''] = mixed;
    return mix(resolveColor(tokens, a), Number(share) / 100, resolveColor(tokens, b));
  }
  if (value.startsWith('var(')) return resolveColor(tokens, value.slice(4, -1));
  if (value.startsWith('#')) return value;
  throw new Error(`Unsupported color for ${name}: ${value}`);
}

function ratio(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function contrast(tokens: Record<string, string>, foreground: string, background: string) {
  return ratio(resolveColor(tokens, foreground), resolveColor(tokens, background));
}

/** `color-mix(in srgb, a share, b)`, as the calendar's hover fill uses. */
function mix(a: string, share: number, b: string) {
  const [x, y] = [channels(a), channels(b)];
  return `#${x
    .map((value, index) =>
      Math.round(value * share + (y[index] ?? 0) * (1 - share))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function hue(hex: string) {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => value / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (!delta) return 0;
  const h =
    max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return (h * 60 + 360) % 360;
}

for (const [index, mode] of ['light', 'dark'].entries()) {
  describe(`${mode} palette accessibility`, () => {
    const tokens = { ...roots[0], ...roots[index] };
    it('keeps the selection visible against the background', () => {
      expect(contrast(tokens, '--selection', '--background')).toBeGreaterThanOrEqual(1.1);
    });

    it('keeps text and action labels at AA contrast', () => {
      for (const surface of ['--background', '--surface', '--selection']) {
        for (const text of [
          '--foreground',
          '--selection-foreground',
          '--secondary-foreground',
          '--accent',
          '--success',
          '--info',
          '--warning',
          '--destructive',
        ]) {
          expect(contrast(tokens, text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(
            4.5,
          );
        }
      }
      expect(contrast(tokens, '--primary-foreground', '--primary')).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens, '--accent-foreground', '--accent')).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens, '--destructive-foreground', '--destructive')).toBeGreaterThanOrEqual(
        4.5,
      );
    });

    it('keeps category labels readable', () => {
      for (const color of [...CATEGORY_COLORS, 'blue', 'violet']) {
        expect(
          contrast(tokens, `--category-${color}-fg`, `--category-${color}-bg`),
          color,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('keeps calendar items readable in every response style and on hover', () => {
      for (const color of CALENDAR_COLORS) {
        const fg = resolveColor(tokens, `--category-${color}-fg`);
        const fill = resolveColor(tokens, `--category-${color}-bg`);
        // Accepted: the fill, and its hover (10% of the colour mixed in).
        expect(ratio(fg, fill), `${color} on its fill`).toBeGreaterThanOrEqual(4.5);
        expect(ratio(fg, mix(fg, 0.1, fill)), `${color} on hover`).toBeGreaterThanOrEqual(4.5);
        // No response and tentative: text and outline on the background, and on
        // a Month day outside the month (the surface).
        for (const surface of ['--background', '--surface']) {
          const behind = resolveColor(tokens, surface);
          expect(ratio(fg, behind), `${color} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it('keeps the accent apart from every calendar colour', () => {
      const accent = resolveColor(tokens, '--accent');
      for (const color of CALENDAR_COLORS) {
        const fg = resolveColor(tokens, `--category-${color}-fg`);
        const fill = resolveColor(tokens, `--category-${color}-bg`);
        const distance = Math.abs(hue(accent) - hue(fg));
        expect(Math.min(distance, 360 - distance), `${color} hue`).toBeGreaterThanOrEqual(30);
        // The current-time line and today circle stand out on a calendar fill.
        expect(ratio(accent, fill), `accent on ${color}`).toBeGreaterThanOrEqual(3);
      }
    });

    it('keeps focus rings, control boundaries and logo shapes distinguishable', () => {
      for (const surface of ['--background', '--surface']) {
        for (const mark of ['--ring', '--input', '--primary', '--destructive']) {
          expect(contrast(tokens, mark, surface), `${mark} on ${surface}`).toBeGreaterThanOrEqual(
            3,
          );
        }
      }
      for (const mark of ['--brand-pink', '--logo-square']) {
        expect(contrast(tokens, mark, '--background'), mark).toBeGreaterThanOrEqual(3);
      }
    });
  });
}
