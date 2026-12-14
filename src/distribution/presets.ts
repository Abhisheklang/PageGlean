// The four named scrape presets, as the distribution surfaces
// present them: the command line, the MCP server, both SDKs and the
// playground picker all use these names and descriptions. A preset
// is sent to the server as the scrape request's preset field; the
// server expands it into output options, and any output option set
// explicitly on the same request wins over the preset's value.

export interface ScrapePreset {
  name: string;
  description: string;
  // What the server fills in when this preset is named, in plain
  // words for help text and picker hints.
  fills: string;
}

export const SCRAPE_PRESETS: readonly ScrapePreset[] = [
  {
    name: 'reader',
    description: 'A page to read: front matter, then fit markdown with boilerplate trimmed.',
    fills: 'output.format frontmatter, output.fitMarkdown true',
  },
  {
    name: 'index',
    description: 'A page to index: plain text cut into heading chunks of about 512 tokens.',
    fills: 'output.format plain, heading chunking at 512 tokens with 64 tokens of overlap',
  },
  {
    name: 'research',
    description:
      'A page to cite: fit markdown with numbered citations, cut into heading chunks of about 1000 tokens.',
    fills: 'output.format citations, output.fitMarkdown true, heading chunking at 1000 tokens',
  },
  {
    name: 'agent',
    description:
      'A page for an agent context window: fit markdown in structured chunks, capped at 4000 tokens, links kept as text and images as alt text.',
    fills:
      'output.fitMarkdown true, structured chunking at 800 tokens, a 4000 token truncate budget, link and image retention',
  },
] as const;

export type ScrapePresetName = (typeof SCRAPE_PRESETS)[number]['name'];

export function scrapePreset(name: string): ScrapePreset | null {
  return SCRAPE_PRESETS.find((preset) => preset.name === name) ?? null;
}

export function presetNames(): string[] {
  return SCRAPE_PRESETS.map((preset) => preset.name);
}
