/** Platform strings. Also given to templates as `text`. */
export interface PlatformText {
  skipToContent: string;
  home: string;
  posts: string;
  allPosts: string;
  search: string;
  searchDescription: string;
  searchPlaceholder: string;
  searchNeedsJavaScript: string;
  tags: string;
  postTags: string;
  tableOfContents: string;
  previousPage: string;
  nextPage: string;
  pagination: string;
  postNavigation: string;
  newerPost: string;
  olderPost: string;
  updatedAt: string;
  /** A link from a post card to the post. */
  readMore: string;
  /** After `post.readingTimeMinutes`: "5 min read". */
  minuteRead: string;
  notFoundTitle: string;
  notFoundMessage: string;
  backHome: string;
  rss: string;
}

const ZH: PlatformText = {
  skipToContent: '跳至主要內容',
  home: '首頁',
  posts: '文章',
  allPosts: '所有文章',
  search: '搜尋',
  searchDescription: '搜尋文章標題與內容。',
  searchPlaceholder: '搜尋文章…',
  searchNeedsJavaScript: '搜尋需要 JavaScript。你仍可瀏覽所有文章。',
  tags: '主題',
  postTags: '文章主題',
  tableOfContents: '文章目錄',
  previousPage: '上一頁',
  nextPage: '下一頁',
  pagination: '文章分頁',
  postNavigation: '文章導覽',
  newerPost: '較新文章',
  olderPost: '較舊文章',
  updatedAt: '更新於',
  readMore: '繼續閱讀',
  minuteRead: '分鐘閱讀',
  notFoundTitle: '找不到頁面',
  notFoundMessage: '這個網址不存在，或內容已經移動。',
  backHome: '返回首頁',
  rss: 'RSS 訂閱',
};

const EN: PlatformText = {
  skipToContent: 'Skip to main content',
  home: 'Home',
  posts: 'Posts',
  allPosts: 'All posts',
  search: 'Search',
  searchDescription: 'Search article titles and content.',
  searchPlaceholder: 'Search posts…',
  searchNeedsJavaScript: 'Search needs JavaScript. You can still browse all posts.',
  tags: 'Topics',
  postTags: 'Post topics',
  tableOfContents: 'Table of contents',
  previousPage: 'Previous',
  nextPage: 'Next',
  pagination: 'Post pagination',
  postNavigation: 'Post navigation',
  newerPost: 'Newer post',
  olderPost: 'Older post',
  updatedAt: 'Updated',
  readMore: 'Read more',
  minuteRead: 'min read',
  notFoundTitle: 'Page not found',
  notFoundMessage: 'This address does not exist, or its content has moved.',
  backHome: 'Back to home',
  rss: 'RSS feed',
};

export function platformText(language: string): PlatformText {
  return language.toLowerCase().startsWith('zh') ? ZH : EN;
}
