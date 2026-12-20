import { describe, expect, it } from 'vitest';
import { loadBundledDesign } from '../src/design/defaults.js';
import {
  newWriterText,
  writerTextProfile,
  type WriterTextEntry,
} from '../src/security/writer-text.js';

const profile = (files: Record<string, string>) =>
  writerTextProfile(files).map(({ kind, text }) => `${kind}: ${text}`);

describe('writerTextProfile', () => {
  it('finds nothing in the bundled default design', async () => {
    expect(writerTextProfile((await loadBundledDesign()).files)).toEqual([]);
  });

  it('finds words in template HTML, but not tags, attributes, entities, digits or symbols', () => {
    expect(
      profile({
        'a.liquid': `<p class="intro note" aria-label="Main">Thoughts on {{ site.title }}</p>
<!-- a comment --><span>· → 2026 &mdash; &#183; ✨</span>{% comment %}Hidden words{% endcomment %}
{% if post %}<a href="{{ post.url }}" title="Open">Read more</a>{% endif %}`,
      }),
    ).toEqual(['literal-text: Thoughts on', 'literal-text: Read more']);
  });

  it('finds Liquid strings that reach the page', () => {
    expect(
      profile({
        'a.liquid': `{{ "Featured" }}{% assign label = 'New post' %}{{ post.publishedAt | date: "%Y-%m-%d" }}
{{ site.description | default: "A blog" }}{{ post.tags | map: 'name' | join: ', ' }}{% if x == "word" %}{% endif %}`,
      }),
    ).toEqual(['literal-text: Featured', 'literal-text: New post', 'literal-text: A blog']);
  });

  it('finds words in date formats, tag arguments, separators, URL appends and stray brackets', () => {
    expect(
      profile({
        'a.liquid': `{{ post.publishedAt | date: "Posted on %B %e, %Y" }}{% cycle 'Prev', 'Next' %}
{% render 'card.liquid', label: "Invented" %}{{ post.tags | map: 'name' | join: ' and ' }}
{{ post.url | append: "Visit now" }}{{ post.description | truncate: 80, " (more)" }}<p>< to the blog></p>`,
        'card.liquid': '<p>{{ label }}</p>',
      }),
    ).toEqual([
      'literal-text: < to the blog>',
      'literal-text: Posted on ,',
      'literal-text: Prev',
      'literal-text: Next',
      'literal-text: Invented',
      'literal-text: and',
      'literal-text: Visit now',
      'literal-text: (more)',
      'rewrite-filter: post.description | truncate',
    ]);
  });

  it.each([
    ['{{ post.title | upcase }}', 'post.title | upcase'],
    ['{{ site.description | truncate: 80 }}', 'site.description | truncate'],
    ['{% for tag in post.tags %}{{ tag.name | capitalize }}{% endfor %}', 'tag.name | capitalize'],
    ['{% for h in post.headings %}{{ h.text | slice: 0, 10 }}{% endfor %}', 'h.text | slice'],
    ['{{ author.bio | remove: "x" }}', 'author.bio | remove'],
    ['{% assign t = post.title %}{{ t | downcase }}', 't | downcase'],
    ['{% assign t = post.title | append: "!" %}', 'post.title | append'],
  ])('finds a filter that rewrites a writer field: %s', (template, text) => {
    expect(profile({ 'a.liquid': template })).toContain(`rewrite-filter: ${text}`);
  });

  it('allows filters that keep the text, and platform strings', () => {
    expect(
      profile({
        'a.liquid': `{{ post.title | escape }}{{ site.description | default: site.title }}{{ post.title | size }}
{{ text.posts | upcase }}{{ nav.home | append: "#top" }}{{ post.url | append: "#comments" }}
{{ post.title | lstrip | rstrip }}{{ post.publishedAt | date: "%-d %b %Y" }}
{% case route.kind %}{% when 'post', "page" %}{% endcase %}{% cycle 'group': '·', '→' %}`,
      }),
    ).toEqual([]);
  });

  it('finds words in CSS content, not symbols or counters', () => {
    expect(
      profile({
        's.css': `.a::before { content: "New"; } .b::after { content: " → "; } .c::before { content: counter(x) ". "; }`,
      }),
    ).toEqual(['css-content: New']);
  });
});

describe('newWriterText', () => {
  const entry = (kind: WriterTextEntry['kind'], text: string, path = 'a.liquid') => ({
    kind,
    path,
    text,
  });
  it('keeps only what is new, by kind and text, and what the request did not give', () => {
    const before = [entry('literal-text', 'My tagline')];
    const after = [
      entry('literal-text', 'My tagline', 'b.liquid'),
      entry('literal-text', 'Invented words'),
      entry('literal-text', 'Notes on cooking'),
      entry('css-content', 'New'),
      entry('rewrite-filter', 'post.title | upcase'),
    ];
    expect(
      newWriterText(before, after, 'Put "Notes on   cooking" under the title, all caps').map(
        (item) => item.text,
      ),
    ).toEqual(['Invented words', 'New', 'post.title | upcase']);
  });
});
