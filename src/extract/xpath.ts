import * as cheerio from 'cheerio';

// A small XPath evaluator for extraction fields, covering the subset
// people write against HTML pages:
//
//   //div[@class='price']          descendant search
//   /html/body/div[2]/span         absolute path, position per parent
//   //a[contains(@href,'/docs')]   attribute contains
//   //li[starts-with(@id,'item-')]
//   //p[text()='Total']            exact text
//   //p[contains(text(),'Total')]
//   //div[@id='a' and @class='b']  and / or in a predicate
//   //h2[last()]                   last matching child per parent
//   //a/@href                      attribute value
//   //span/text()                  text value
//   *                              any element
//
// Anything outside that subset is refused at schema validation with
// the reason, rather than silently matching nothing. Evaluation runs
// over the same DOM cheerio parsed, with a result cap so a broad
// expression on a huge page stays bounded.

export interface XPathNode {
  // The element's text, whitespace-collapsed, or the attribute or
  // text() value the expression ended on.
  value: string;
  // The element's outer HTML, for array-of-objects item scoping.
  // Empty when the expression ended on an attribute or text().
  html: string;
}

const MAX_XPATH_LENGTH = 500;
const MAX_RESULTS = 500;

interface Predicate {
  kind: 'position' | 'last' | 'attr-equals' | 'attr-exists' | 'attr-contains' | 'attr-starts' | 'text-equals' | 'text-contains';
  attr?: string;
  value?: string;
  position?: number;
}

interface Step {
  axis: 'child' | 'descendant';
  name: string; // tag name, '*', '@attr' or 'text()'
  predicates: Predicate[][][];
}

export class XPathError extends Error {}

function parsePredicate(raw: string): Predicate[][] {
  // One bracket group: conditions joined by and/or. The result is a
  // list of alternatives (or), each a list of conditions (and).
  const alternatives: Predicate[][] = [[]];
  const parts = raw.split(/\s+(and|or)\s+/);
  let joiner = 'and';
  for (const part of parts) {
    if (part === 'and' || part === 'or') {
      joiner = part;
      continue;
    }
    const condition = parseCondition(part.trim());
    if (joiner === 'or') alternatives.push([condition]);
    else (alternatives[alternatives.length - 1] as Predicate[]).push(condition);
    joiner = 'and';
  }
  return alternatives;
}

function parseCondition(raw: string): Predicate {
  if (/^\d+$/.test(raw)) return { kind: 'position', position: Number(raw) };
  if (raw === 'last()') return { kind: 'last' };
  let match = /^@([\w-]+)\s*=\s*(['"])(.*?)\2$/.exec(raw);
  if (match) return { kind: 'attr-equals', attr: (match[1] as string).toLowerCase(), value: match[3] };
  match = /^@([\w-]+)$/.exec(raw);
  if (match) return { kind: 'attr-exists', attr: (match[1] as string).toLowerCase() };
  match = /^contains\(\s*@([\w-]+)\s*,\s*(['"])(.*?)\2\s*\)$/.exec(raw);
  if (match) return { kind: 'attr-contains', attr: (match[1] as string).toLowerCase(), value: match[3] };
  match = /^starts-with\(\s*@([\w-]+)\s*,\s*(['"])(.*?)\2\s*\)$/.exec(raw);
  if (match) return { kind: 'attr-starts', attr: (match[1] as string).toLowerCase(), value: match[3] };
  match = /^text\(\)\s*=\s*(['"])(.*?)\1$/.exec(raw);
  if (match) return { kind: 'text-equals', value: match[2] };
  match = /^contains\(\s*text\(\)\s*,\s*(['"])(.*?)\1\s*\)$/.exec(raw);
  if (match) return { kind: 'text-contains', value: match[2] };
  throw new XPathError(
    `the predicate [${raw}] is outside the supported subset (position, last(), @attr, @attr='value', contains(@attr,'value'), starts-with(@attr,'value'), text()='value', contains(text(),'value'), joined by and/or)`,
  );
}

export function parseXPath(expression: string): Step[] {
  const source = expression.trim();
  if (source === '' || source.length > MAX_XPATH_LENGTH) {
    throw new XPathError(`an XPath must be between 1 and ${MAX_XPATH_LENGTH} characters`);
  }
  if (!source.startsWith('/')) {
    throw new XPathError("an XPath must start with '/' or '//', for example //div[@class='price']");
  }
  const steps: Step[] = [];
  let pos = 0;
  while (pos < source.length) {
    let axis: Step['axis'] = 'child';
    if (source.startsWith('//', pos)) {
      axis = 'descendant';
      pos += 2;
    } else if (source[pos] === '/') {
      pos += 1;
    } else {
      throw new XPathError(`expected '/' at position ${pos + 1} in the XPath`);
    }
    if (pos >= source.length) throw new XPathError('the XPath ends with a slash and no step after it');
    const nameMatch = /^(@[\w-]+|text\(\)|\*|[\w-]+)/.exec(source.slice(pos));
    if (!nameMatch) throw new XPathError(`the step at position ${pos + 1} is not a tag name, *, @attribute or text()`);
    const name = (nameMatch[1] as string).toLowerCase();
    pos += (nameMatch[1] as string).length;
    const predicates: Predicate[][][] = [];
    while (source[pos] === '[') {
      // Find the closing bracket, ignoring brackets inside quotes.
      let depth = 0;
      let quote: string | null = null;
      let end = -1;
      for (let i = pos; i < source.length; i += 1) {
        const char = source[i] as string;
        if (quote) {
          if (char === quote) quote = null;
        } else if (char === "'" || char === '"') quote = char;
        else if (char === '[') depth += 1;
        else if (char === ']') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end === -1) throw new XPathError('a predicate bracket is never closed');
      predicates.push(parsePredicate(source.slice(pos + 1, end)));
      pos = end + 1;
    }
    steps.push({ axis, name, predicates });
    if ((name.startsWith('@') || name === 'text()') && pos < source.length) {
      throw new XPathError('an @attribute or text() step must be the last step of the XPath');
    }
  }
  return steps;
}

export function isValidXPath(expression: string): boolean {
  try {
    parseXPath(expression);
    return true;
  } catch {
    return false;
  }
}

// The DOM node shape cheerio hands back. Kept structural so this
// module does not depend on domhandler's exported types.
interface DomNode {
  type: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
  parent?: DomNode | null;
  data?: string;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function nodeText(node: DomNode): string {
  if (node.type === 'text') return node.data ?? '';
  let out = '';
  for (const child of node.children ?? []) out += nodeText(child);
  return out;
}

function isElement(node: DomNode): boolean {
  return node.type === 'tag';
}

function descendants(node: DomNode, out: DomNode[]): void {
  for (const child of node.children ?? []) {
    if (isElement(child)) {
      out.push(child);
      descendants(child, out);
    }
  }
}

function conditionHolds(node: DomNode, condition: Predicate): boolean {
  const attrs = node.attribs ?? {};
  switch (condition.kind) {
    case 'attr-exists':
      return condition.attr !== undefined && attrs[condition.attr] !== undefined;
    case 'attr-equals':
      return attrs[condition.attr as string] === condition.value;
    case 'attr-contains':
      return (attrs[condition.attr as string] ?? '').includes(condition.value ?? '');
    case 'attr-starts':
      return (attrs[condition.attr as string] ?? '').startsWith(condition.value ?? '');
    case 'text-equals':
      return collapse(nodeText(node)) === condition.value;
    case 'text-contains':
      return collapse(nodeText(node)).includes(condition.value ?? '');
    default:
      return true;
  }
}

// Applies one step to a set of context nodes. Position predicates
// count within each parent, the way XPath defines them: div[2] is
// the second div child of its parent, not the second div overall.
function applyStep(context: DomNode[], step: Step): DomNode[] {
  const matched: DomNode[] = [];
  const seen = new Set<DomNode>();
  for (const parent of context) {
    let candidates: DomNode[];
    if (step.axis === 'descendant') {
      const all: DomNode[] = [];
      descendants(parent, all);
      candidates = all.filter((node) => step.name === '*' || node.name === step.name);
    } else {
      candidates = (parent.children ?? []).filter(
        (node) => isElement(node) && (step.name === '*' || node.name === step.name),
      );
    }
    for (const group of step.predicates) {
      // group is the or-alternatives of one bracket; a candidate
      // passes when one alternative's conditions all hold. Position
      // and last() are read per parent group below.
      const positional = group.flat().find((c) => c.kind === 'position' || c.kind === 'last');
      const filtered = candidates.filter((node) =>
        group.some((alternative) =>
          alternative.every((condition) =>
            condition.kind === 'position' || condition.kind === 'last'
              ? true
              : conditionHolds(node, condition),
          ),
        ),
      );
      if (positional?.kind === 'position') {
        const byParent = new Map<DomNode | null, DomNode[]>();
        for (const node of filtered) {
          const key = node.parent ?? null;
          const list = byParent.get(key) ?? [];
          list.push(node);
          byParent.set(key, list);
        }
        candidates = [...byParent.values()]
          .map((list) => list[(positional.position as number) - 1])
          .filter((node): node is DomNode => node !== undefined);
      } else if (positional?.kind === 'last') {
        const byParent = new Map<DomNode | null, DomNode[]>();
        for (const node of filtered) {
          const key = node.parent ?? null;
          const list = byParent.get(key) ?? [];
          list.push(node);
          byParent.set(key, list);
        }
        candidates = [...byParent.values()].map((list) => list[list.length - 1] as DomNode);
      } else {
        candidates = filtered;
      }
    }
    for (const node of candidates) {
      if (!seen.has(node)) {
        seen.add(node);
        matched.push(node);
      }
    }
  }
  return matched.slice(0, MAX_RESULTS);
}

// Evaluates an XPath against a page of HTML (or a fragment, for
// array-of-objects item scoping, where a relative-looking expression
// still starts from the fragment root).
export function evaluateXPath(html: string, expression: string): XPathNode[] {
  const steps = parseXPath(expression);
  const $ = cheerio.load(html, null, false);
  const root = $.root()[0] as unknown as DomNode;
  let context: DomNode[] = [root];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as Step;
    const isLast = index === steps.length - 1;
    if (isLast && (step.name.startsWith('@') || step.name === 'text()')) {
      const parents =
        step.axis === 'descendant'
          ? applyStep(context, { axis: 'descendant', name: '*', predicates: step.predicates })
          : context;
      const values: XPathNode[] = [];
      for (const node of parents) {
        if (step.name === 'text()') {
          const value = collapse(nodeText(node));
          if (value) values.push({ value, html: '' });
        } else {
          const value = node.attribs?.[step.name.slice(1)];
          if (value !== undefined && value !== '') values.push({ value, html: '' });
        }
        if (values.length >= MAX_RESULTS) break;
      }
      return values;
    }
    context = applyStep(context, step);
    if (context.length === 0) return [];
  }
  return context.map((node) => ({
    value: collapse(nodeText(node)),
    html: $.html(node as never) ?? '',
  }));
}
