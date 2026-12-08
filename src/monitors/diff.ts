// Semantic diffing of two versions of a page, over the cleaned
// markdown structure rather than the raw HTML: headings added or
// removed, paragraph-level text changes, and the title. Raw HTML noise
// (attribute churn, script changes, whitespace) never reaches the
// markdown, so it never shows up here.

export interface PageShape {
  title: string | null;
  markdown: string;
}

export interface MarkdownDiff {
  changed: boolean;
  titleChanged: boolean;
  headingsAdded: string[];
  headingsRemoved: string[];
  paragraphsAdded: number;
  paragraphsRemoved: number;
  paragraphsChanged: number;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function headingsOf(markdown: string): string[] {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('#'))
    .map((line) => normalise(line.replace(/^#+\s*/, '')))
    .filter((line) => line.length > 0);
}

function paragraphsOf(markdown: string): string[] {
  return markdown
    .split(/\n\s*\n/)
    .map((block) => normalise(block))
    .filter((block) => block.length > 0 && !block.startsWith('#'));
}

function multisetDifference(before: string[], after: string[]): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const item of before) counts.set(item, (counts.get(item) ?? 0) + 1);
  let added = 0;
  for (const item of after) {
    const remaining = counts.get(item) ?? 0;
    if (remaining > 0) counts.set(item, remaining - 1);
    else added += 1;
  }
  let removed = 0;
  for (const value of counts.values()) removed += value;
  return { added, removed };
}

export function diffMarkdown(before: PageShape, after: PageShape): MarkdownDiff {
  const titleChanged = (before.title ?? '') !== (after.title ?? '');

  const beforeHeadings = new Set(headingsOf(before.markdown));
  const afterHeadings = new Set(headingsOf(after.markdown));
  const headingsAdded = [...afterHeadings].filter((heading) => !beforeHeadings.has(heading));
  const headingsRemoved = [...beforeHeadings].filter((heading) => !afterHeadings.has(heading));

  // Paragraphs are compared as multisets of whole blocks. Blocks that
  // appear on both sides cancel out; of the rest, pairs count as
  // edited paragraphs and the unpaired remainder as added or removed.
  const { added, removed } = multisetDifference(
    paragraphsOf(before.markdown),
    paragraphsOf(after.markdown),
  );
  const paragraphsChanged = Math.min(added, removed);

  const diff: MarkdownDiff = {
    changed: false,
    titleChanged,
    headingsAdded,
    headingsRemoved,
    paragraphsAdded: added - paragraphsChanged,
    paragraphsRemoved: removed - paragraphsChanged,
    paragraphsChanged,
  };
  diff.changed =
    diff.titleChanged ||
    diff.headingsAdded.length > 0 ||
    diff.headingsRemoved.length > 0 ||
    diff.paragraphsAdded > 0 ||
    diff.paragraphsRemoved > 0 ||
    diff.paragraphsChanged > 0;
  return diff;
}

// A one-paragraph plain summary of a diff, used in schedule digests.
export function summariseDiff(diff: MarkdownDiff): string {
  if (!diff.changed) return 'No changes.';
  const parts: string[] = [];
  if (diff.titleChanged) parts.push('the title changed');
  if (diff.headingsAdded.length > 0) {
    parts.push(
      `${diff.headingsAdded.length} heading${diff.headingsAdded.length === 1 ? '' : 's'} added (${diff.headingsAdded.join('; ')})`,
    );
  }
  if (diff.headingsRemoved.length > 0) {
    parts.push(
      `${diff.headingsRemoved.length} heading${diff.headingsRemoved.length === 1 ? '' : 's'} removed (${diff.headingsRemoved.join('; ')})`,
    );
  }
  if (diff.paragraphsChanged > 0) {
    parts.push(`${diff.paragraphsChanged} paragraph${diff.paragraphsChanged === 1 ? '' : 's'} edited`);
  }
  if (diff.paragraphsAdded > 0) {
    parts.push(`${diff.paragraphsAdded} paragraph${diff.paragraphsAdded === 1 ? '' : 's'} added`);
  }
  if (diff.paragraphsRemoved > 0) {
    parts.push(`${diff.paragraphsRemoved} paragraph${diff.paragraphsRemoved === 1 ? '' : 's'} removed`);
  }
  return `Changes: ${parts.join(', ')}.`;
}
