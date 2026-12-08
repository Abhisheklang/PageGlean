// Token counts are estimates, at four characters per token. That ratio is
// the common rule of thumb for English text; the receipt labels the numbers
// as estimates so nobody mistakes them for a tokenizer's exact count.
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}
