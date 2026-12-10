export interface SiteMetadata {
  title: string;
  description: string;
  language: string;
}

export interface Author {
  name: string;
  bio: string;
}

export interface Tag {
  name: string;
  slug: string;
}

export interface Heading {
  depth: number;
  slug: string;
  text: string;
}

export interface Post {
  /** Stable identifier; equals the slug, as in V2. */
  id: string;
  slug: string;
  title: string;
  description: string;
  publishedAt: string;
  updatedAt: string | null;
  tags: Tag[];
  /** Sanitized Markdown as imported. */
  markdown: string;
  /** Trusted article HTML produced by the content pipeline. */
  html: string;
  /** Plain text of the article, for search and summaries. */
  text: string;
  headings: Heading[];
  readingTimeMinutes: number;
  /** Site-relative URL path, e.g. `/blog/hello/`. */
  path: string;
}

/** An immutable, fully processed content version. Rendering never re-runs Markdown. */
export interface ContentSnapshot {
  schemaVersion: 1;
  /** Hash of everything below; identifies the snapshot. */
  id: string;
  site: SiteMetadata;
  author: Author;
  /** Newest first. */
  posts: Post[];
  /** Sorted by name. */
  tags: Tag[];
  /** Class-based syntax highlighting rules for every code block in `posts`. */
  syntaxCss: string;
  createdAt: string;
}
