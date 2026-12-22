/** Color arithmetic without a CSS parser, so the Studio client can import it too. */

export type Rgb = readonly [number, number, number];

function luminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The WCAG contrast ratio of two opaque colors. */
export function contrast(left: Rgb, right: Rgb): number {
  const [light, dark] = [luminance(left), luminance(right)].sort((a, b) => b - a);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

/** The channels of a `#rrggbb` color, or null for anything else. */
export function fromHex(value: string): Rgb | null {
  if (!/^#[0-9a-f]{6}$/iu.test(value)) return null;
  const channel = (at: number) => Number.parseInt(value.slice(at, at + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

/** `#rrggbb`. */
export const toHex = (rgb: Rgb) =>
  `#${rgb
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    max === red
      ? ((green - blue) / delta + 6) % 6
      : max === green
        ? (blue - red) / delta + 2
        : (red - green) / delta + 4;
  return [hue * 60, saturation, lightness];
}

function fromHsl([hue, saturation, lightness]: [number, number, number]): Rgb {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  const [r, g, b] =
    hue < 60
      ? [chroma, x, 0]
      : hue < 120
        ? [x, chroma, 0]
        : hue < 180
          ? [0, chroma, x]
          : hue < 240
            ? [0, x, chroma]
            : hue < 300
              ? [x, 0, chroma]
              : [chroma, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

/**
 * The color nearest to `color`, keeping its hue and saturation, that reaches `minimum` on every
 * background: its lightness moves in small steps, darker or lighter, whichever gets there first.
 */
export function readableColor(
  color: Rgb,
  backgrounds: readonly Rgb[],
  minimum: number,
): string | null {
  const [hue, saturation, lightness] = toHsl(color);
  const passes = (candidate: string) => {
    const rgb = fromHex(candidate);
    return rgb !== null && backgrounds.every((background) => contrast(rgb, background) >= minimum);
  };
  for (let step = 1; step <= 200; step += 1)
    for (const direction of [-1, 1]) {
      const next = lightness + (direction * step) / 200;
      if (next < 0 || next > 1) continue;
      const candidate = toHex(fromHsl([hue, saturation, next]));
      if (passes(candidate)) return candidate;
    }
  return null;
}
