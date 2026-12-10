/** Where a writer's notes come from. */
export enum ContentSourceName {
  HACKMD = 'hackmd',
}

/** A note as its source returns it, before the import normalizes it. */
export interface SourcePost {
  id: string;
  title: string;
  content: string;
  description?: string;
  slug: string;
  date: string;
  tags?: string[];
  updatedAt?: string;
}

export interface SourceAuthor {
  name: string;
  bio: string;
}

/** A writer's published notes and profile, e.g. on HackMD. */
export interface ContentSource {
  readonly name: ContentSourceName;
  getPosts(): Promise<{ posts: SourcePost[] }>;
  getAuthor(): Promise<SourceAuthor>;
}
