import { describe, expect, it } from 'vitest';
import { compileTemplates } from '../src/templates/liquid.js';

async function renderOne(
  source: string,
  scope: Record<string, unknown> = {},
  extra: Record<string, string> = {},
  globals: Record<string, unknown> = {},
) {
  const { templates, diagnostics } = compileTemplates({ 'page.liquid': source, ...extra });
  if (!templates)
    throw new Error(diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
  return templates.render('page.liquid', scope, globals);
}

function codes(files: Record<string, string>): string[] {
  return compileTemplates(files).diagnostics.map((item) => item.code);
}

describe('restricted Liquid', () => {
  it('escapes every output by default', async () => {
    await expect(renderOne('{{ x }}', { x: '<img src=x onerror=alert(1)>' })).resolves.toBe(
      '&lt;img src=x onerror=alert(1)&gt;',
    );
  });

  it('has no raw escape hatch', () => {
    expect(codes({ 'page.liquid': '{{ x | raw }}' })).toEqual(['template.syntax']);
    expect(codes({ 'page.liquid': '{% raw %}<script>{% endraw %}' })).toEqual(['template.syntax']);
    expect(codes({ 'page.liquid': '{% echo x %}' })).toEqual(['template.syntax']);
    expect(codes({ 'page.liquid': '{% liquid echo x %}' })).toEqual(['template.syntax']);
  });

  it('rejects include, layout and dynamic partial paths', () => {
    const partial = { 'card.liquid': 'card' };
    expect(codes({ 'page.liquid': "{% include 'card.liquid' %}", ...partial })).toEqual([
      'template.syntax',
    ]);
    expect(codes({ 'page.liquid': "{% layout 'card.liquid' %}", ...partial })).toEqual([
      'template.syntax',
    ]);
    expect(codes({ 'page.liquid': '{% render name %}', ...partial })).toEqual(['template.syntax']);
    expect(codes({ 'page.liquid': "{% render 'card{{ x }}.liquid' %}", ...partial })).toEqual([
      'template.syntax',
    ]);
  });

  it('only resolves partials inside the workspace', () => {
    expect(codes({ 'page.liquid': "{% render '../../etc/passwd' %}" })).toEqual([
      'template.missing-partial',
    ]);
    expect(codes({ 'page.liquid': "{% render '/etc/passwd' %}" })).toEqual([
      'template.missing-partial',
    ]);
  });

  it('rejects recursive and deeply nested partials', () => {
    expect(codes({ 'a.liquid': "{% render 'a.liquid' %}" })).toContain(
      'template.recursive-partial',
    );
    expect(
      codes({
        'a.liquid': "{% render 'b.liquid' %}",
        'b.liquid': "{% if x %}{% render 'a.liquid' %}{% endif %}",
      }),
    ).toContain('template.recursive-partial');
    const chain: Record<string, string> = {};
    for (let index = 0; index < 20; index += 1)
      chain[`p${String(index)}.liquid`] =
        index === 19 ? 'end' : `{% render 'p${String(index + 1)}.liquid' %}`;
    expect(codes(chain)).toContain('template.too-deep');
  });

  it('renders static partials with explicit arguments and globals', async () => {
    const html = await renderOne(
      "{% for post in posts %}{% render 'card.liquid', post: post %}{% endfor %}",
      { posts: [{ title: 'A' }, { title: 'B' }] },
      { 'card.liquid': '<h2>{{ post.title }} · {{ site.title }}</h2>' },
      { site: { title: 'Journal' } },
    );
    expect(html).toBe('<h2>A · Journal</h2><h2>B · Journal</h2>');
    // Partials see only what they are given plus globals, never the caller's locals.
    await expect(
      renderOne(
        "{% assign secret = 'x' %}{% render 'card.liquid' %}",
        {},
        { 'card.liquid': '{{ secret }}' },
      ),
    ).rejects.toThrow();
  });

  it('cannot reach prototypes, constructors or host objects', async () => {
    const post = { title: 'A' };
    await expect(renderOne('{{ post.constructor }}', { post })).rejects.toThrow();
    await expect(renderOne('{{ post.__proto__ }}', { post })).rejects.toThrow();
    await expect(renderOne('{{ post.title.constructor.name }}', { post })).rejects.toThrow();
    await expect(renderOne('{{ process.env }}', { post })).rejects.toThrow();
    await expect(
      renderOne('{{ posts | map: "constructor" | join }}', { posts: [post] }),
    ).resolves.not.toContain('function');
  });

  it('fails on unknown variables and filters, but allows optional fields in conditions', async () => {
    await expect(renderOne('{{ missing }}')).rejects.toThrow();
    expect(codes({ 'page.liquid': '{{ x | sample }}' })).toEqual(['template.syntax']);
    await expect(
      renderOne('{% if post.updatedAt %}u{% else %}n{% endif %}', { post: {} }),
    ).resolves.toBe('n');
  });

  it('formats dates in UTC, the same in preview and production', async () => {
    await expect(
      renderOne('{{ d | date: "%Y-%m-%d %H:%M" }}', { d: '2025-03-01T23:30:00.000Z' }),
    ).resolves.toBe('2025-03-01 23:30');
  });

  it('stops runaway loops and oversized output', async () => {
    await expect(renderOne('{% for i in (1..100000000) %}{{ i }}{% endfor %}')).rejects.toThrow();
    await expect(
      renderOne(
        '{% for a in (1..2000) %}{% for b in (1..2000) %}xxxxxxxxxx{% endfor %}{% endfor %}',
      ),
    ).rejects.toThrow();
  });
});
