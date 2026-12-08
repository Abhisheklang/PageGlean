import { tokeniseWords } from './crawler.js';

// Auto-tagging: the tags a crawl attaches to each page when the
// caller asks for them. The method is deterministic and documented
// here in full: a page's words are counted with the title weighing
// three, each heading two, and the opening 1500 characters of the
// markdown one (the heading lines are part of that opening text, so
// a heading word scores three in all). Common words (the stop list
// below) and words shorter than three letters never count, and
// neither do pure numbers. A
// word needs a score of at least three to become a tag, so a word
// qualifies by appearing in the title, in a heading and the text, or
// three times in the opening text. At most five tags are kept, the
// highest scores first, with ties broken alphabetically so the same
// page always gets the same tags.
//
// The tags are the page's own frequent words, nothing more: they say
// what the page talks about in its own vocabulary, and no label set
// or model is involved.

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'what',
  'when', 'where', 'which', 'into', 'over', 'under', 'page', 'pages',
  'site', 'website', 'find', 'show', 'list', 'all', 'any', 'our', 'your',
  'their', 'its', 'are', 'was', 'were', 'has', 'have', 'had', 'will',
  'you', 'they', 'them', 'then', 'than', 'but', 'not', 'can', 'could',
  'one', 'two', 'first', 'more', 'most', 'other', 'some', 'such',
  'only', 'also', 'just', 'like', 'well', 'back', 'even', 'still',
  'every', 'each', 'within', 'without', 'along', 'across', 'before',
  'after', 'between', 'through', 'during', 'being', 'been', 'does',
  'did', 'get', 'gets', 'set', 'see', 'new', 'used', 'using', 'use',
  'how', 'why', 'who', 'whom', 'his', 'her', 'she', 'him', 'were',
  'them', 'these', 'those', 'there', 'here', 'out', 'off', 'per',
  'via', 'may', 'might', 'must', 'shall', 'would', 'should',
]);

const MAX_TAGS = 5;
const MIN_TAG_SCORE = 3;
const OPENING_CHARS = 1500;

export function tagsForPage(title: string | null, markdown: string): string[] {
  const scores = new Map<string, number>();
  const add = (text: string, weight: number): void => {
    for (const token of tokeniseWords(text)) {
      if (token.length < 3 || STOPWORDS.has(token) || /^\d+$/.test(token)) continue;
      scores.set(token, (scores.get(token) ?? 0) + weight);
    }
  };
  if (title) add(title, 3);
  for (const line of markdown.split('\n')) {
    if (/^#{1,6}\s/.test(line)) add(line.replace(/^#+\s*/, ''), 2);
  }
  add(markdown.slice(0, OPENING_CHARS), 1);
  return [...scores.entries()]
    .filter(([, score]) => score >= MIN_TAG_SCORE)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TAGS)
    .map(([word]) => word);
}
