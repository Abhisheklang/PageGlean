declare module 'turndown-plugin-gfm' {
  import type TurndownService from 'turndown';

  const gfm: TurndownService.Plugin;
  const tables: TurndownService.Plugin;
  const strikethrough: TurndownService.Plugin;
  const taskListItems: TurndownService.Plugin;
  const highlightedCodeBlock: TurndownService.Plugin;

  export { gfm, tables, strikethrough, taskListItems, highlightedCodeBlock };
}
