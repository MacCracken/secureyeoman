/** The colours of the themes: what goes wrong must be readable in each of them. */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { DARK_THEMES } from './hooks/useTheme';

const css = readFileSync(`${import.meta.dirname}/index.css`, 'utf8');

/** The declarations of the block that sets up `theme`. */
function block(theme: string): string {
  const selector = theme === 'dark' ? '.dark' : `html[data-theme="${theme}"]`;
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`index.css has no block for ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}

function luminance(hsl: string): number {
  const [h, s, l] = hsl.split(' ').map((part) => parseFloat(part));
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const value =
      l / 100 - ((s / 100) * Math.min(l, 100 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) / 100;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
}

function contrast(declarations: string, a: string, b: string): number {
  const [low, high] = [a, b]
    .map((name) => {
      const value = new RegExp(`--${name}: ([^;]+);`).exec(declarations)?.[1];
      if (!value) throw new Error(`no --${name}`);
      return luminance(value);
    })
    .sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

describe('dark themes', () => {
  // Error messages, "delete" icons and failed states are written in the destructive colour.
  it.each([...DARK_THEMES])('%s: errors can be read', (theme) => {
    const colours = block(theme);
    expect(contrast(colours, 'destructive', 'background')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(colours, 'destructive', 'card')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(colours, 'destructive', 'destructive-foreground')).toBeGreaterThanOrEqual(4.5);
  });

  it('switches `dark:` classes with the theme, not with the operating system', () => {
    expect(css).toContain('@custom-variant dark (&:where(.dark, .dark *));');
  });

  it('lets the browser draw its own controls dark, and light in the light themes', () => {
    expect(block('dark')).toContain('color-scheme: dark;');
    expect(css.slice(css.indexOf('\n:root {')).split('}')[0]).toContain('color-scheme: light;');
  });
});
