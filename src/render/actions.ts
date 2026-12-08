import { z } from 'zod';

// The browser actions a caller may ask a scrape to perform before the
// page is read. The set is deliberately small and every value in it is
// bounded: a wait of at most ten seconds, a scroll of at most ten
// thousand pixels either way, selectors of at most 500 characters, and
// typed text of at most 1000 characters. There is no action that runs
// caller-supplied script, follows a caller-supplied navigation, or
// downloads a file; the list is data for the render helper, never code.

export type BrowserAction =
  | { type: 'wait'; ms: number }
  | { type: 'scroll'; amount?: number }
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string };

export interface ActionResult {
  type: string;
  ok: boolean;
  error?: string;
}

const selector = z
  .string()
  .min(1, 'An action selector is empty. Send the CSS selector of the element to use.')
  .max(500, 'An action selector is longer than 500 characters. Shorten it.');

export const browserActionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('wait'),
      ms: z
        .number()
        .int('A wait must be a whole number of milliseconds.')
        .min(0, 'A wait cannot be negative.')
        .max(10_000, 'A wait can be at most 10000 milliseconds.'),
    })
    .strict(),
  z
    .object({
      type: z.literal('scroll'),
      amount: z
        .number()
        .int('A scroll amount must be a whole number of pixels.')
        .min(-10_000, 'A scroll can be at most 10000 pixels up.')
        .max(10_000, 'A scroll can be at most 10000 pixels down.')
        .optional(),
    })
    .strict(),
  z.object({ type: z.literal('click'), selector }).strict(),
  z
    .object({
      type: z.literal('type'),
      selector,
      text: z.string().max(1000, 'Text typed by an action can be at most 1000 characters. Shorten it.'),
    })
    .strict(),
]);

export const browserActionsSchema = z
  .array(browserActionSchema)
  .max(10, 'A scrape takes at most 10 browser actions. Split longer scripts across two scrapes.');
