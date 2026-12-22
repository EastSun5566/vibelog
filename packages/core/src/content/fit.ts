import type { ContentSnapshot, Post } from './types.js';

/** A post the Studio lays out to see whether it fits the design (ADR-042). */
export interface PostToCheck {
  path: string;
  title: string;
}

/** Each post costs the Studio two layouts of a page, so only a few are checked. */
export const MAX_POSTS_TO_CHECK = 5;
/** Only the newest posts are looked at, so a very large blog stays cheap. */
const MAX_POSTS_READ = 300;
/** A cell wraps at about this many characters, so longer text does not widen its column. */
const WRAPPING_CELL = 30;

const PRE = /<pre\b[^>]*>([\s\S]*?)<\/pre>/gu;
const TAG = /<[^>]*>/gu;
/** Text that breaks anywhere: a Chinese or Japanese sentence is not one long word. */
const CJK = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/gu;

const plain = (html: string) => html.replace(TAG, '').replace(/&(?:#\w+|\w+);/gu, '.');

/** The third longest code line of a block: one long line alone is not worth a suggestion. */
function codeWidth(post: Post): number {
  let widest = 0;
  for (const [, code = ''] of post.html.matchAll(PRE)) {
    const lengths = plain(code)
      .split('\n')
      .map((line) => line.length)
      .sort((a, b) => b - a);
    widest = Math.max(widest, lengths[2] ?? 0);
  }
  return widest;
}

function tableWidth(post: Post): number {
  let widest = 0;
  for (const [table] of post.html.matchAll(/<table\b[\s\S]*?<\/table>/gu)) {
    const columns: number[] = [];
    for (const row of table.split(/<tr\b/u).slice(1))
      row
        .split(/<t[hd]\b[^>]*>/u)
        .slice(1)
        .forEach((cell, index) => {
          const length = Math.min(plain(cell).trim().length, WRAPPING_CELL);
          columns[index] = Math.max(columns[index] ?? 0, length);
        });
    // Every column also takes its padding, about four characters.
    widest = Math.max(
      widest,
      columns.reduce((sum, length) => sum + length + 4, 0),
    );
  }
  return widest;
}

function longestWord(post: Post): number {
  const words = plain(post.html.replace(PRE, ' ').replaceAll('<', ' <')).replace(CJK, ' ');
  let longest = 0;
  for (const word of words.split(/\s+/u)) longest = Math.max(longest, word.length);
  return longest;
}

/**
 * The posts most likely not to fit a design: the newest one, then those with the most headings,
 * the widest table, the longest code lines and the longest word. The Studio measures them; this
 * only picks where to look.
 */
export function postsToCheck(content: Pick<ContentSnapshot, 'posts'>): PostToCheck[] {
  const posts = content.posts.slice(0, MAX_POSTS_READ);
  const picked = new Set<Post>(posts.slice(0, 1));
  const listed = (post: Post) =>
    post.headings.filter(({ depth }) => depth === 2 || depth === 3).length;
  for (const measure of [listed, tableWidth, codeWidth, longestWord]) {
    let most = 0;
    let widest: Post | null = null;
    for (const post of posts) {
      const value = measure(post);
      if (value <= most) continue;
      most = value;
      widest = post;
    }
    if (widest) picked.add(widest);
  }
  return [...picked].slice(0, MAX_POSTS_TO_CHECK).map(({ path, title }) => ({ path, title }));
}
