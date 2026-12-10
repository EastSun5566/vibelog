import type { Blockquote, Code, Paragraph, PhrasingContent, Root, RootContent, Text } from 'mdast';
import { isDangerousMarkdownUrl } from './sanitize.js';

type CompatibleNode = Root | RootContent | PhrasingContent;
type CompatibleParent = CompatibleNode & { children: CompatibleNode[] };
interface HastData {
  directiveLabel?: boolean | null;
  hackmdOpen?: boolean;
  hackmdTitle?: string;
  hName?: string;
  hProperties?: Record<string, unknown>;
}

const CALLOUT_TITLES = {
  caution: 'Caution',
  danger: 'Danger',
  important: 'Important',
  info: 'Info',
  note: 'Note',
  success: 'Success',
  tip: 'Tip',
  warning: 'Warning',
} as const;

type CalloutType = keyof typeof CALLOUT_TITLES;

const GITHUB_ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\r\n]+))?(?:\r?\n|$)/iu;
const HACKMD_CALLOUTS = new Set<CalloutType>(['info', 'success', 'warning', 'danger']);

function hasChildren(node: CompatibleNode): node is CompatibleParent {
  return 'children' in node && Array.isArray(node.children);
}

function dataFor(node: CompatibleNode): HastData {
  const nodeWithData = node as CompatibleNode & { data?: HastData };
  nodeWithData.data ??= {};
  return nodeWithData.data;
}

function textFrom(children: PhrasingContent[]): string {
  return children
    .map((child) => {
      if ('value' in child && typeof child.value === 'string') return child.value;
      return hasChildren(child) ? textFrom(child.children as PhrasingContent[]) : '';
    })
    .join('')
    .trim();
}

function titleParagraph(title: string, className: string, hName = 'p'): Paragraph {
  return {
    type: 'paragraph',
    data: {
      hName,
      hProperties: { className: [className] },
    } as Paragraph['data'],
    children: [{ type: 'text', value: title }],
  };
}

function directiveTitle(
  node: Extract<RootContent, { type: 'containerDirective' }>,
  fallback: string,
): string {
  const explicitTitle = (node.data as HastData | undefined)?.hackmdTitle?.trim();
  if (explicitTitle) return explicitTitle;
  const firstChild = node.children[0];
  if (
    firstChild?.type !== 'paragraph' ||
    !(firstChild.data as HastData | undefined)?.directiveLabel
  )
    return fallback;
  node.children.shift();
  return textFrom(firstChild.children) || fallback;
}

function transformContainer(node: Extract<RootContent, { type: 'containerDirective' }>): boolean {
  const name = node.name.toLowerCase();
  if (name === 'spoiler') {
    const title = directiveTitle(node, 'Details');
    const data = dataFor(node);
    const open = data.hackmdOpen === true || node.attributes?.state === 'open';
    data.hName = 'details';
    data.hProperties = { className: ['spoiler'], ...(open ? { open: true } : {}) };
    node.children.unshift(titleParagraph(title, 'spoiler-title', 'summary'));
    return true;
  }

  if (!HACKMD_CALLOUTS.has(name as CalloutType)) return false;
  const type = name as CalloutType;
  const title = directiveTitle(node, CALLOUT_TITLES[type]);
  const data = dataFor(node);
  data.hName = 'aside';
  data.hProperties = {
    ariaLabel: title,
    className: ['callout', `callout-${type}`],
  };
  node.children.unshift(titleParagraph(title, 'callout-title'));
  return true;
}

function transformAlert(node: Blockquote): void {
  const firstParagraph = node.children[0];
  if (firstParagraph?.type !== 'paragraph') return;
  const firstContent = firstParagraph.children[0];
  if (firstContent?.type !== 'text') return;
  const match = GITHUB_ALERT.exec(firstContent.value);
  if (!match?.[1]) return;

  const type = match[1].toLowerCase() as CalloutType;
  const custom = match[2]?.trim() ?? '';
  const title = custom === '' ? CALLOUT_TITLES[type] : custom;
  firstContent.value = firstContent.value.slice(match[0].length).trimStart();
  if (!firstContent.value) firstParagraph.children.shift();
  if (firstParagraph.children.length === 0) node.children.shift();

  const data = dataFor(node);
  data.hName = 'aside';
  data.hProperties = {
    ariaLabel: title,
    className: ['callout', `callout-${type}`],
  };
  node.children.unshift(titleParagraph(title, 'callout-title'));
}

interface TransformState {
  nextCodeLine?: number;
}

function addCodeMeta(node: Code, value: string): void {
  node.meta = `${node.meta ?? ''} ${value}`.trim();
}

function normalizeCodeLanguage(node: Code, state: TransformState): void {
  if (!node.lang) return;
  if (node.lang === '!') {
    node.lang = 'text';
    addCodeMeta(node, 'wrap-code');
    return;
  }
  const match = /^([a-z][a-z0-9+#.-]*)(?:=(\d+|\+)?)$/iu.exec(node.lang);
  if (!match?.[1]) return;
  node.lang = match[1];
  const start =
    match[2] === '+'
      ? (state.nextCodeLine ?? 1)
      : Number.parseInt(match[2] === undefined || match[2] === '' ? '1' : match[2], 10);
  addCodeMeta(node, `line-start=${String(start)}`);
  state.nextCodeLine = start + node.value.split(/\r?\n/u).length;
}

function textNode(value: string): Text {
  return { type: 'text', value };
}

function inlineElement(hName: string, children: PhrasingContent[]): PhrasingContent {
  return {
    type: 'emphasis',
    data: { hName } as PhrasingContent['data'],
    children,
  };
}

const INLINE_EXTENSION =
  /==([^=\n]+)==|\+\+([^+\n]+)\+\+|(?<!~)~([^~\n]+)~(?!~)|(?<!\^)\^([^^\n]+)\^(?!\^)|\{([^{}|\n]+)\|([^{}|\n]+)\}/gu;

function transformInlineText(node: Text, source: string): PhrasingContent[] {
  if (!/[=+~^{}|]/u.test(node.value)) return [node];
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  // Markdown escapes and entities change the source slice. Leaving the whole
  // node alone preserves the author's literal input rather than guessing.
  if (source && start !== undefined && end !== undefined && source.slice(start, end) !== node.value)
    return [node];

  const output: PhrasingContent[] = [];
  let cursor = 0;
  for (const match of node.value.matchAll(INLINE_EXTENSION)) {
    const index = match.index;
    const full = match[0];
    const content = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (index === undefined || !content || content.trim() !== content) continue;
    if (index > cursor) output.push(textNode(node.value.slice(cursor, index)));
    if (match[1]) output.push(inlineElement('mark', [textNode(content)]));
    else if (match[2]) output.push(inlineElement('ins', [textNode(content)]));
    else if (match[3]) output.push(inlineElement('sub', [textNode(content)]));
    else if (match[4]) output.push(inlineElement('sup', [textNode(content)]));
    else if (match[5] && match[6]) {
      output.push(
        inlineElement('ruby', [
          textNode(match[5]),
          inlineElement('rp', [textNode('(')]),
          inlineElement('rt', [textNode(match[6])]),
          inlineElement('rp', [textNode(')')]),
        ]),
      );
    }
    cursor = index + full.length;
  }
  if (cursor === 0) return [node];
  if (cursor < node.value.length) output.push(textNode(node.value.slice(cursor)));
  return output;
}

function paragraphText(node: CompatibleNode): string | undefined {
  if (node.type !== 'paragraph' || node.children.length !== 1 || node.children[0]?.type !== 'text')
    return undefined;
  return node.children[0].value;
}

function spoilerNode(title: string, children: RootContent[], open: boolean): RootContent {
  return {
    type: 'containerDirective',
    name: 'spoiler',
    attributes: {},
    data: { hackmdOpen: open, hackmdTitle: title },
    children,
  } as RootContent;
}

function parseSpaceSpoiler(value: string): { title: string; open: boolean } | null {
  const match = /^:::spoiler[ \t]+(?:\{([^}\r\n]*)\}[ \t]+)?([^\r\n]+)$/u.exec(value);
  if (!match?.[2]) return null;
  const attributes = match[1] ?? '';
  const open = /(?:^|\s)state=(?:["“”'‘’]open["“”'‘’]|open)(?:\s|$)/u.test(attributes);
  return { title: match[2].trim(), open };
}

function normalizeSpaceSpoilers(parent: CompatibleParent): void {
  let index = 0;
  while (index < parent.children.length) {
    const opening = paragraphText(parent.children[index] as CompatibleNode);
    const openingMatch = opening ? parseSpaceSpoiler(opening) : null;
    if (openingMatch) {
      const closingIndex = parent.children.findIndex(
        (candidate, candidateIndex) =>
          candidateIndex > index && paragraphText(candidate)?.trim() === ':::',
      );
      if (closingIndex > index) {
        const body = parent.children.slice(index + 1, closingIndex) as RootContent[];
        parent.children.splice(
          index,
          closingIndex - index + 1,
          spoilerNode(openingMatch.title, body, openingMatch.open),
        );
        index += 1;
        continue;
      }
    }

    const paragraph = parent.children[index];
    if (paragraph?.type === 'paragraph' && paragraph.children.length > 0) {
      const first = paragraph.children[0];
      const last = paragraph.children.at(-1);
      if (first?.type === 'text' && last?.type === 'text') {
        const compactOpeningMatch = /^([^\r\n]+)\r?\n/u.exec(first.value);
        const compactOpening = compactOpeningMatch?.[1];
        const compactMatch = compactOpening ? parseSpaceSpoiler(compactOpening) : null;
        if (compactMatch && /\r?\n:::$/.test(last.value)) {
          const children = [...paragraph.children];
          const firstText = first.value.slice(compactOpeningMatch?.[0].length ?? 0);
          const lastText = last.value.replace(/\r?\n:::$/u, '');
          if (first === last) {
            children[0] = textNode(firstText.replace(/\r?\n:::$/u, ''));
          } else {
            children[0] = textNode(firstText);
            children[children.length - 1] = textNode(lastText);
          }
          const content = children.filter(
            (child) => child.type !== 'text' || child.value.length > 0,
          );
          parent.children.splice(
            index,
            1,
            spoilerNode(
              compactMatch.title,
              [{ type: 'paragraph', children: content }],
              compactMatch.open,
            ),
          );
        }
      }
    }
    index += 1;
  }
}

function isStandaloneToc(node: CompatibleNode): node is Paragraph {
  return (
    node.type === 'paragraph' &&
    node.children.length === 1 &&
    node.children[0]?.type === 'text' &&
    node.children[0].value.trim().toUpperCase() === '[TOC]'
  );
}

function transformChildren(parent: CompatibleParent, source: string, state: TransformState): void {
  normalizeSpaceSpoilers(parent);
  let index = 0;
  while (index < parent.children.length) {
    const node = parent.children[index];
    if (!node) break;

    if ('url' in node && isDangerousMarkdownUrl(node.url)) node.url = 'about:blank#blocked';
    if (node.type === 'html') {
      const literal = textNode(node.value);
      const flow = [
        'root',
        'blockquote',
        'listItem',
        'footnoteDefinition',
        'containerDirective',
      ].includes(parent.type);
      parent.children.splice(index, 1, flow ? { type: 'paragraph', children: [literal] } : literal);
      index += 1;
      continue;
    }
    if (
      node.type === 'textDirective' ||
      node.type === 'leafDirective' ||
      (node.type === 'containerDirective' &&
        node.name.toLowerCase() !== 'spoiler' &&
        !HACKMD_CALLOUTS.has(node.name.toLowerCase() as CalloutType))
    ) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const marker =
        node.type === 'textDirective' ? ':' : node.type === 'leafDirective' ? '::' : ':::';
      const value =
        start !== undefined && end !== undefined && source
          ? source.slice(start, end)
          : `${marker}${node.name} ${textFrom(node.children as PhrasingContent[])}`.trim();
      const literal = textNode(value);
      parent.children.splice(
        index,
        1,
        node.type === 'textDirective' ? literal : { type: 'paragraph', children: [literal] },
      );
      index += 1;
      continue;
    }

    if (hasChildren(node)) transformChildren(node, source, state);
    if (node.type === 'text') {
      const replacement = transformInlineText(node, source);
      if (replacement.length !== 1 || replacement[0] !== node) {
        parent.children.splice(index, 1, ...replacement);
        index += replacement.length;
        continue;
      }
    }
    if (node.type === 'code') normalizeCodeLanguage(node, state);
    if (node.type === 'blockquote') transformAlert(node);

    if (isStandaloneToc(node)) {
      parent.children.splice(index, 1);
      continue;
    }

    if (node.type === 'containerDirective') {
      transformContainer(node);
      index += 1;
      continue;
    }

    index += 1;
  }
}

export function remarkHackmdCompatibility() {
  return (tree: Root, file?: { value?: unknown }) => {
    transformChildren(
      tree as CompatibleParent,
      typeof file?.value === 'string' ? file.value : '',
      {},
    );
  };
}
