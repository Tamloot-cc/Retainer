import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CATEGORY_COLORS } from './colors.js';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../palette.css'), 'utf8');

const roots = [...css.matchAll(/:root(?:\.dark)?\s*\{([^}]+)\}/g)].map((match) =>
  Object.fromEntries(
    [...(match[1] ?? '').matchAll(/(--[\w-]+):\s*(#[\da-f]+|var\(--[\w-]+\));/gi)].map((token) => [
      token[1],
      token[2],
    ]),
  ),
);
function luminance(hex: string) {
  const expanded = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1);
  const [red = 0, green = 0, blue = 0] = (expanded.match(/../g) ?? []).map((part) => {
    const value = Number.parseInt(part, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}
function resolveColor(tokens: Record<string, string>, name: string): string {
  const value = tokens[name];
  if (!value) throw new Error(`Missing contrast token: ${name}`);
  return value.startsWith('var(') ? resolveColor(tokens, value.slice(4, -1)) : value;
}

function contrast(tokens: Record<string, string>, foreground: string, background: string) {
  const a = luminance(resolveColor(tokens, foreground));
  const b = luminance(resolveColor(tokens, background));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

for (const [index, mode] of ['light', 'dark'].entries()) {
  describe(`${mode} palette accessibility`, () => {
    const tokens = { ...roots[0], ...roots[index] };
    it('keeps text and action labels at AA contrast', () => {
      for (const surface of ['--background', '--surface']) {
        for (const text of [
          '--foreground',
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
