/**
 * Colors from a picture of a site the writer likes (ADR-043). The picture is read in the browser
 * and never sent anywhere; only colors are taken from it.
 */

import { fromHex, readableColor, rgbContrast, toHex, type Rgb, type Values } from './style.js';

/** A decoded picture: RGBA, four numbers a pixel. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_BYTES = 20 * 1024 * 1024;
/** Larger pictures are read at a smaller size: every pixel is looked at a few times. */
const MAX_PIXELS = 3_000_000;

export type PictureResult = { pixels: Pixels } | { problem: string };

/** Decodes a picture file. `createImageBitmap` runs no scripts and does not read SVG. */
export async function readPicture(file: Blob): Promise<PictureResult> {
  if (!TYPES.has(file.type)) return { problem: 'Choose a PNG, JPEG, WebP or GIF picture.' };
  if (file.size > MAX_BYTES) return { problem: 'This picture is over 20 MB. Try a smaller one.' };
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (bitmap.width * bitmap.height)));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { problem: 'This browser cannot read pictures.' };
    // Smoothing would mix colors that are not in the picture.
    context.imageSmoothingEnabled = false;
    context.drawImage(bitmap, 0, 0, width, height);
    return { pixels: { data: context.getImageData(0, 0, width, height).data, width, height } };
  } catch {
    return { problem: 'This picture could not be read. Try another one.' };
  } finally {
    bitmap?.close();
  }
}

/** A color of the picture, and the share of it that has the color. */
interface Bin {
  rgb: Rgb;
  share: number;
  /** The share where the next pixels have it too: areas, not photos or edges of letters. */
  flat: number;
  /** The share that has exactly the color. */
  exact: number;
}

/** Counts the picture's colors in groups of nearly equal ones, each named by its commonest. */
function histogram({ data, width, height }: Pixels, include?: (x: number, y: number) => boolean) {
  const keyAt = (at: number) =>
    (((data[at] ?? 0) >> 3) << 10) | (((data[at + 1] ?? 0) >> 3) << 5) | ((data[at + 2] ?? 0) >> 3);
  const groups = new Map<number, { count: number; flat: number; exact: Map<number, number> }>();
  for (let y = 0; y < height - 1; y += 1)
    for (let x = 0; x < width - 1; x += 1) {
      const at = (y * width + x) * 4;
      // Transparent parts have no color.
      if ((data[at + 3] ?? 0) < 128 || (include && !include(x, y))) continue;
      const key = keyAt(at);
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { count: 0, flat: 0, exact: new Map() }));
      group.count += 1;
      if (keyAt(at + 4) === key && keyAt(at + width * 4) === key) group.flat += 1;
      const color = ((data[at] ?? 0) << 16) | ((data[at + 1] ?? 0) << 8) | (data[at + 2] ?? 0);
      group.exact.set(color, (group.exact.get(color) ?? 0) + 1);
    }
  const total = width * height;
  return [...groups.values()].map(({ count, flat, exact }): Bin => {
    let most = 0;
    let color = 0;
    for (const [candidate, times] of exact)
      if (times > most) {
        most = times;
        color = candidate;
      }
    return {
      rgb: [color >> 16, (color >> 8) & 255, color & 255],
      share: count / total,
      flat: flat / total,
      exact: most / total,
    };
  });
}

/** OKLab: distances in it are close to the differences people see. */
function lab([red, green, blue]: Rgb): Rgb {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [linear(red), linear(green), linear(blue)];
  const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b);
  const m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b);
  const s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
  return [
    0.2105 * l + 0.7936 * m - 0.0041 * s,
    1.978 * l - 2.4286 * m + 0.4506 * s,
    0.0259 * l + 0.7828 * m - 0.8087 * s,
  ];
}
function distance(left: Rgb, right: Rgb): number {
  const [a, b] = [lab(left), lab(right)];
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
const chroma = (color: Rgb) => {
  const [, a, b] = lab(color);
  return Math.hypot(a, b);
};

/** A background covers at least this share in one flat color. */
const MIN_BACKGROUND = 0.03;

/** The colors that can be the page's background, the likeliest first; none in a photo. */
export function readBackgrounds(pixels: Pixels): string[] {
  const found: Rgb[] = [];
  for (const { rgb, flat } of histogram(pixels).sort((a, b) => b.flat - a.flat)) {
    if (flat < MIN_BACKGROUND || found.length === 4) break;
    if (found.every((other) => distance(other, rgb) > 0.03)) found.push(rgb);
  }
  return found.map(toHex);
}

/** The colors a page has on one of its backgrounds. */
export interface PageColors {
  background: string;
  /** Of cards and code blocks, when the picture shows one. */
  surface: string | null;
  text: string | null;
  /** Of links and buttons, the most used first. */
  accents: string[];
}

/** The inks of one hue on a background. */
interface Hue {
  angle: number;
  share: number;
  /** The hue's clearest color, and the share that has exactly it. */
  color: Rgb;
  exact: number;
}
const sameHue = (left: { angle: number }, right: { angle: number }) =>
  Math.abs(Math.atan2(Math.sin(left.angle - right.angle), Math.cos(left.angle - right.angle))) <
  0.45;

/**
 * One color per hue, the most used first: letters also have every shade between their color and
 * the background.
 */
function huesOf(bins: Bin[], ground: Rgb): Hue[] {
  const hues: { angle: number; share: number; inks: Bin[] }[] = [];
  for (const ink of bins.sort((a, b) => b.share - a.share)) {
    if (chroma(ink.rgb) <= 0.06 || rgbContrast(ink.rgb, ground) < 1.3) continue;
    if (distance(ink.rgb, ground) <= 0.15) continue;
    const [, a, b] = lab(ink.rgb);
    const angle = Math.atan2(b, a);
    const near = hues.find((hue) => sameHue(hue, { angle }));
    if (near) {
      near.share += ink.share;
      near.inks.push(ink);
    } else hues.push({ angle, share: ink.share, inks: [ink] });
  }
  const weight = ({ rgb, share }: Bin) => share * chroma(rgb) * rgbContrast(rgb, ground);
  return hues
    .filter(({ share }) => share > 0.0003)
    .sort((a, b) => b.share - a.share)
    .map(({ angle, share, inks }) => {
      const best = inks.reduce((top, ink) => (weight(ink) > weight(top) ? ink : top));
      return { angle, share, color: best.rgb, exact: best.exact };
    });
}

const TILE = 16;
/** Text and links sit on the background: only tiles with this share of it are looked at. */
const TILE_BACKGROUND = 0.3;

export function readPage(pixels: Pixels, background: string): PageColors {
  const ground = fromHex(background) ?? [255, 255, 255];
  const { data, width, height } = pixels;
  const columns = Math.ceil(width / TILE);
  const tileOf = (x: number, y: number) => Math.floor(y / TILE) * columns + Math.floor(x / TILE);
  const counts = new Uint16Array(columns * Math.ceil(height / TILE));
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const difference =
        Math.abs((data[at] ?? 0) - ground[0]) +
        Math.abs((data[at + 1] ?? 0) - ground[1]) +
        Math.abs((data[at + 2] ?? 0) - ground[2]);
      // JPEG moves a flat color by a few steps.
      if (difference < 18) counts[tileOf(x, y)] = (counts[tileOf(x, y)] ?? 0) + 1;
    }
  const onGround = (column: number, row: number) =>
    column >= 0 &&
    column < columns &&
    (counts[row * columns + column] ?? 0) > TILE * TILE * TILE_BACKGROUND;
  /** The tile and those beside it have background: text, not the edge of a photo or a button. */
  const isInside = (x: number, y: number) => {
    const [column, row] = [Math.floor(x / TILE), Math.floor(y / TILE)];
    const last = Math.ceil(height / TILE) - 1;
    return (
      onGround(column, row) &&
      (column === 0 || onGround(column - 1, row)) &&
      (column === columns - 1 || onGround(column + 1, row)) &&
      (row === 0 || onGround(column, row - 1)) &&
      (row === last || onGround(column, row + 1))
    );
  };
  const inside = histogram(pixels, isInside);
  const edges = histogram(
    pixels,
    (x, y) => onGround(Math.floor(x / TILE), Math.floor(y / TILE)) && !isInside(x, y),
  );

  const surface = histogram(pixels)
    .sort((a, b) => b.flat - a.flat)
    .find(({ rgb, flat }) => {
      const apart = distance(rgb, ground);
      return flat > 0.01 && apart > 0.008 && apart < 0.12 && rgbContrast(rgb, ground) < 1.6;
    });

  // The strongest ink, past the few pixels that are stronger by chance.
  const strongest = (bins: Bin[]) => {
    const inks = bins
      .filter(({ rgb }) => rgbContrast(rgb, ground) >= 4.5 && chroma(rgb) < 0.08)
      .sort((a, b) => rgbContrast(b.rgb, ground) - rgbContrast(a.rgb, ground));
    let left = inks.reduce((sum, { share }) => sum + share, 0) * 0.15;
    return inks.find(({ share }) => (left -= share) <= 0);
  };
  const text = strongest(inside) ?? strongest(edges);

  // Links first. At edges only a solid color counts, as a button's: a photo has many shades.
  const links = huesOf(inside, ground);
  const buttons = huesOf(edges, ground).filter(
    (hue) => hue.exact > hue.share * 0.1 && links.every((link) => !sameHue(link, hue)),
  );
  const accents = [...links, ...buttons].slice(0, 4).map(({ color }) => toHex(color));

  return {
    background,
    surface: surface ? toHex(surface.rgb) : null,
    text: text ? toHex(text.rgb) : null,
    accents,
  };
}

// ---- From colors to a look. ----

const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const mix = (from: Rgb, to: Rgb, amount: number): Rgb => [
  from[0] + (to[0] - from[0]) * amount,
  from[1] + (to[1] - from[1]) * amount,
  from[2] + (to[2] - from[2]) * amount,
];
const rounded = (color: Rgb) => fromHex(toHex(color)) ?? color;

/** The text color to fall back on: near black or near white, whichever reads better. */
export const plainText = (background: string) =>
  rgbContrast(BLACK, fromHex(background) ?? WHITE) >=
  rgbContrast(WHITE, fromHex(background) ?? WHITE)
    ? '#1f2328'
    : '#e6e8eb';

/** The same minimums as the readability check (ADR-040). */
const TEXT_CONTRAST = 4.5;
const LINK_CONTRAST = 3;

/**
 * The `:root` values for these colors. Text and links are made darker or lighter until they can
 * be read on the page and on cards; what the picture did not show is mixed from the rest. The
 * typeface and the column width are not part of it.
 */
export function referenceLook(colors: {
  background: string;
  surface: string | null;
  text: string;
  accent: string;
}): Values {
  const background = fromHex(colors.background) ?? WHITE;
  const dark = rgbContrast(WHITE, background) > rgbContrast(BLACK, background);
  const wanted = fromHex(colors.text) ?? (dark ? WHITE : BLACK);
  const readable = (color: Rgb, grounds: readonly Rgb[], minimum: number): Rgb | null =>
    grounds.every((ground) => rgbContrast(color, ground) >= minimum)
      ? color
      : fromHex(readableColor(color, grounds, minimum) ?? '');
  let surface = rounded(
    (colors.surface === null ? null : fromHex(colors.surface)) ?? mix(background, wanted, 0.05),
  );
  let text = readable(wanted, [background, surface], TEXT_CONTRAST);
  if (!text) {
    // On a middle gray no color reads on both: then cards have no color of their own.
    surface = background;
    text = readable(wanted, [background], TEXT_CONTRAST) ?? (dark ? WHITE : BLACK);
  }
  const grounds = [background, surface];
  const muted = readable(rounded(mix(text, background, 0.35)), grounds, TEXT_CONTRAST) ?? text;
  const accent = readable(fromHex(colors.accent) ?? text, grounds, LINK_CONTRAST) ?? text;
  return {
    'color-scheme': dark ? 'dark' : 'light',
    '--background': toHex(background),
    '--surface': toHex(surface),
    '--text': toHex(text),
    '--muted': toHex(muted),
    '--border': toHex(mix(background, text, 0.16)),
    '--accent': toHex(accent),
  };
}
