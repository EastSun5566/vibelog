import { readability } from '@vibelog/core';
import { describe, expect, it } from 'vitest';
import {
  plainText,
  readBackgrounds,
  readPage,
  readPicture,
  referenceLook,
  type Pixels,
} from '../src/studio-client/reference.js';
import { fromHex, writeStyle } from '../src/studio-client/style.js';

/** Repeatable noise. */
function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

function picture(width: number, height: number, background: string) {
  const data = new Uint8ClampedArray(width * height * 4);
  const pixels: Pixels = { data, width, height };
  const set = (x: number, y: number, [r, g, b]: readonly number[]) => {
    data.set([r ?? 0, g ?? 0, b ?? 0, 255], (y * width + x) * 4);
  };
  const fill = (x: number, y: number, w: number, h: number, color: string) => {
    for (let row = y; row < y + h; row += 1)
      for (let column = x; column < x + w; column += 1) set(column, row, fromHex(color) ?? []);
  };
  /** Strokes two pixels wide, as letters are. */
  const write = (x: number, y: number, w: number, color: string) => {
    for (let column = x; column < x + w; column += 6) fill(column, y, 2, 10, color);
  };
  fill(0, 0, width, height, background);
  return { pixels, set, fill, write };
}

/** A page with text, a link, a card and, if asked, a photo over its top half. */
function page(colors: { ground: string; card: string; text: string; link: string }, photo = false) {
  const { pixels, set, fill, write } = picture(320, 320, colors.ground);
  for (let line = 170; line < 270; line += 20) write(20, line, 280, colors.text);
  write(120, 210, 60, colors.link);
  fill(20, 280, 200, 30, colors.card);
  if (photo) {
    const random = randomFrom(7);
    for (let y = 0; y < 150; y += 1)
      for (let x = 0; x < 320; x += 1)
        set(x, y, [200 + random() * 55, random() * 160, random() * 80]);
  }
  return pixels;
}
const LIGHT = { ground: '#fbf8f3', card: '#f1eadf', text: '#1f1d1a', link: '#c2410c' };
const DARK = { ground: '#16181d', card: '#1f232a', text: '#e6e8eb', link: '#7cc4fa' };

describe('Colors from a picture (ADR-043)', () => {
  it.each([
    ['light', LIGHT],
    ['dark', DARK],
  ])('reads a %s page, with a photo on it or not', (_name, colors) => {
    for (const photo of [false, true]) {
      const pixels = page(colors, photo);
      expect(readBackgrounds(pixels)[0]).toBe(colors.ground);
      expect(readPage(pixels, colors.ground)).toEqual({
        background: colors.ground,
        surface: colors.card,
        text: colors.text,
        accents: [colors.link],
      });
    }
  });

  it('finds no background in noise, and only a background in one color', () => {
    const { pixels, set } = picture(200, 200, '#000000');
    const random = randomFrom(3);
    for (let y = 0; y < 200; y += 1)
      for (let x = 0; x < 200; x += 1) set(x, y, [random() * 255, random() * 255, random() * 255]);
    expect(readBackgrounds(pixels)).toEqual([]);

    const plain = picture(50, 50, '#336699').pixels;
    expect(readBackgrounds(plain)).toEqual(['#336699']);
    expect(readPage(plain, '#336699')).toEqual({
      background: '#336699',
      surface: null,
      text: null,
      accents: [],
    });
    // Too small to say anything.
    expect(readBackgrounds(picture(1, 1, '#ffffff').pixels)).toEqual([]);
    // Transparent parts have no color.
    expect(
      readBackgrounds({ data: new Uint8ClampedArray(40 * 40 * 4), width: 40, height: 40 }),
    ).toEqual([]);
  });

  it('offers the other flat colors as backgrounds, each read on its own', () => {
    const { pixels, fill, write } = picture(320, 320, '#ffffff');
    fill(0, 0, 320, 120, '#0f1411');
    write(20, 40, 200, '#5fd68a');
    write(20, 200, 200, '#075985');
    expect(readBackgrounds(pixels)).toEqual(['#ffffff', '#0f1411']);
    expect(readPage(pixels, '#ffffff').accents).toEqual(['#075985']);
    expect(readPage(pixels, '#0f1411').accents).toEqual(['#5fd68a']);
  });

  it('keeps colors that can be read, and moves the others only as far as needed', () => {
    const look = referenceLook({
      background: LIGHT.ground,
      surface: LIGHT.card,
      text: LIGHT.text,
      accent: LIGHT.link,
    });
    expect(look).toMatchObject({
      'color-scheme': 'light',
      '--background': LIGHT.ground,
      '--surface': LIGHT.card,
      '--text': LIGHT.text,
      '--accent': LIGHT.link,
    });
    const yellow = referenceLook({
      background: '#ffffff',
      surface: null,
      text: '#1f2328',
      accent: '#ffcc00',
    });
    expect(yellow['--accent']).not.toBe('#ffcc00');
    // Still a yellow: red and green, no blue.
    expect(yellow['--accent']).toMatch(/^#[0-9a-f]{4}00$/u);
    expect(
      referenceLook({ background: '#101010', surface: null, text: '#eeeeee', accent: '#7cc4fa' })[
        'color-scheme'
      ],
    ).toBe('dark');
    expect(plainText('#ffffff')).toBe('#1f2328');
    expect(plainText('#111111')).toBe('#e6e8eb');
  });

  it('makes a look that passes the readability check from any colors', () => {
    const random = randomFrom(11);
    const color = () =>
      `#${Math.floor(random() * 0x1000000)
        .toString(16)
        .padStart(6, '0')}`;
    const START = ':root { --background: #fff; --text: #000; --accent: #00f; --font-body: serif; }';
    for (let round = 0; round < 500; round += 1) {
      const colors = {
        background: color(),
        surface: round % 3 ? color() : null,
        text: color(),
        accent: color(),
      };
      const css = writeStyle(START, referenceLook(colors));
      const issues = readability([{ path: 'styles/theme.css', css }], 'en').filter(
        ({ code }) => code === 'readability.contrast',
      );
      expect(issues, JSON.stringify(colors)).toEqual([]);
      // The background is the one thing taken as it is.
      expect(css).toContain(`--background: ${colors.background}`);
      expect(css).toContain('--font-body: serif');
    }
  });

  it('refuses files that are not pictures or are too large, before decoding them', async () => {
    const problem = async (file: Blob) => {
      const result = await readPicture(file);
      return 'problem' in result ? result.problem : null;
    };
    expect(await problem(new Blob(['<svg/>'], { type: 'image/svg+xml' }))).toContain('PNG');
    expect(await problem(new Blob(['x'], { type: 'text/plain' }))).toContain('PNG');
    const large = new Blob([new Uint8Array(20 * 1024 * 1024 + 1)], { type: 'image/png' });
    expect(await problem(large)).toContain('20 MB');
    // No decoder here, as with a broken file in a browser.
    expect(await problem(new Blob(['x'], { type: 'image/png' }))).toContain('could not be read');
  });
});
