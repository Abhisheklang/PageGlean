// Token accounting over results PageGlean already returns. The
// server reports estimated markdown tokens on every scrape, a
// tokensSpent total on crawl and batch jobs, and the provider's own
// token counts when a language model call reports them. This module
// adds those numbers up across one result or a list of them. It
// invents nothing: a cost figure appears only when the caller
// supplies their own price per thousand tokens, and it is labelled
// an estimate at that price.

export interface UsageSummary {
  // How many result objects were read.
  results: number;
  // Estimated tokens of cleaned markdown, summed over scrape
  // receipts and job pages. Jobs that report tokensSpent without
  // pages count that total instead, never both.
  markdownTokens: number;
  // Estimated tokens of the raw HTML those pages came from, where a
  // receipt reported it.
  rawHtmlTokens: number;
  // Provider-reported language model tokens, where a result carried
  // them (providerUsage on extraction, usage on schema inference
  // and ask).
  providerPromptTokens: number;
  providerCompletionTokens: number;
  providerTotalTokens: number;
  // Present only when the caller supplied a price.
  estimatedCost?: number;
  pricePerThousandTokens?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberField(record: Record<string, unknown>, name: string): number {
  const value = record[name];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function addProviderUsage(summary: UsageSummary, value: unknown): void {
  if (!isRecord(value)) return;
  summary.providerPromptTokens += numberField(value, 'promptTokens');
  summary.providerCompletionTokens += numberField(value, 'completionTokens');
  summary.providerTotalTokens += numberField(value, 'totalTokens');
}

function addResult(summary: UsageSummary, value: unknown): void {
  if (!isRecord(value)) return;
  summary.results += 1;
  addProviderUsage(summary, value.providerUsage);
  addProviderUsage(summary, value.usage);
  if (isRecord(value.tokens)) {
    summary.markdownTokens += numberField(value.tokens, 'markdown');
    summary.rawHtmlTokens += numberField(value.tokens, 'rawHtml');
  }
  const pages = Array.isArray(value.pages) ? value.pages : null;
  if (pages && pages.length > 0) {
    for (const page of pages) {
      if (isRecord(page) && isRecord(page.tokens)) {
        summary.markdownTokens += numberField(page.tokens, 'markdown');
        summary.rawHtmlTokens += numberField(page.tokens, 'rawHtml');
      }
    }
  } else if (typeof value.tokensSpent === 'number') {
    // A job summary without its pages: the job's own running total
    // is the markdown estimate for the whole job.
    summary.markdownTokens += numberField(value, 'tokensSpent');
  }
  const nested = Array.isArray(value.results) ? value.results : null;
  if (nested) {
    for (const entry of nested) {
      if (isRecord(entry) && isRecord(entry.tokens)) {
        summary.markdownTokens += numberField(entry.tokens, 'markdown');
        summary.rawHtmlTokens += numberField(entry.tokens, 'rawHtml');
      }
    }
  }
}

export function summarizeUsage(
  input: unknown,
  pricePerThousandTokens?: number,
): UsageSummary {
  const summary: UsageSummary = {
    results: 0,
    markdownTokens: 0,
    rawHtmlTokens: 0,
    providerPromptTokens: 0,
    providerCompletionTokens: 0,
    providerTotalTokens: 0,
  };
  if (Array.isArray(input)) {
    for (const entry of input) addResult(summary, entry);
  } else {
    addResult(summary, input);
  }
  if (
    pricePerThousandTokens !== undefined &&
    Number.isFinite(pricePerThousandTokens) &&
    pricePerThousandTokens >= 0
  ) {
    const billable = summary.markdownTokens + summary.providerTotalTokens;
    summary.pricePerThousandTokens = pricePerThousandTokens;
    summary.estimatedCost = Math.round((billable / 1000) * pricePerThousandTokens * 1e6) / 1e6;
  }
  return summary;
}
