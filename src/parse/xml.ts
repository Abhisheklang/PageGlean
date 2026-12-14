import { ScrapeError } from '../guard/errors.js';

// A small XML reader for the parts inside Office files and for XML
// uploads. It builds a plain element tree and nothing more: no
// external entities are ever fetched, and a document that declares
// its own entities is refused outright, which closes both the
// external-entity (XXE) route and entity-expansion ("billion
// laughs") documents in one rule. The five predefined entities and
// numeric character references are decoded. Depth, node count and
// input size are capped so a hostile file stays cheap to refuse.

export interface XmlElement {
  // The full tag name as written, prefix included ("w:p").
  name: string;
  // The tag name without its namespace prefix ("p").
  local: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  // Text directly inside this element, entity-decoded, in order.
  // Child elements' text is not included; use xmlText for that.
  text: string;
}

const MAX_XML_CHARS = 32 * 1024 * 1024;
const MAX_DEPTH = 200;
const MAX_NODES = 500_000;

function fail(message: string): ScrapeError {
  return new ScrapeError('PARSE_FAILED', message, 422);
}

export function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body.startsWith('#x')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[body] ?? whole;
  });
}

export function parseXml(input: string): XmlElement {
  if (input.length > MAX_XML_CHARS) {
    throw fail(`The XML is larger than ${MAX_XML_CHARS} characters, so PageGlean will not parse it.`);
  }
  const text = input.replace(/^\uFEFF/, '');
  let pos = 0;
  let nodes = 0;

  const skipMisc = (): void => {
    for (;;) {
      while (pos < text.length && /\s/.test(text[pos] as string)) pos += 1;
      if (text.startsWith('<?', pos)) {
        const end = text.indexOf('?>', pos + 2);
        if (end === -1) throw fail('The XML has an unterminated processing instruction.');
        pos = end + 2;
        continue;
      }
      if (text.startsWith('<!--', pos)) {
        const end = text.indexOf('-->', pos + 4);
        if (end === -1) throw fail('The XML has an unterminated comment.');
        pos = end + 3;
        continue;
      }
      if (text.startsWith('<!DOCTYPE', pos)) {
        // A doctype may carry an internal subset in brackets. Entity
        // declarations inside it are the XXE and expansion route, so
        // their presence refuses the document. A plain doctype with
        // no subset is skipped.
        const subsetAt = text.indexOf('[', pos);
        const closeAt = text.indexOf('>', pos);
        if (closeAt === -1) throw fail('The XML has an unterminated doctype.');
        if (subsetAt !== -1 && subsetAt < closeAt) {
          const subsetEnd = text.indexOf(']>', subsetAt);
          if (subsetEnd === -1) throw fail('The XML has an unterminated doctype.');
          const subset = text.slice(subsetAt, subsetEnd);
          if (/<!ENTITY/i.test(subset)) {
            throw fail('The XML declares its own entities. PageGlean does not resolve declared entities, so the document was refused.');
          }
          pos = subsetEnd + 2;
        } else {
          pos = closeAt + 1;
        }
        continue;
      }
      return;
    }
  };

  const parseElement = (depth: number): XmlElement => {
    if (depth > MAX_DEPTH) throw fail(`The XML nests deeper than ${MAX_DEPTH} levels, so PageGlean will not parse it.`);
    nodes += 1;
    if (nodes > MAX_NODES) throw fail(`The XML holds more than ${MAX_NODES} elements, so PageGlean will not parse it.`);
    // text[pos] is '<' and the next character starts the name.
    pos += 1;
    const nameMatch = /^[^\s/>]+/.exec(text.slice(pos, pos + 256));
    if (!nameMatch) throw fail('The XML has an element with no name.');
    const name = nameMatch[0];
    pos += name.length;
    const element: XmlElement = {
      name,
      local: name.includes(':') ? (name.split(':').pop() as string) : name,
      attrs: {},
      children: [],
      text: '',
    };

    for (;;) {
      while (pos < text.length && /\s/.test(text[pos] as string)) pos += 1;
      if (text.startsWith('/>', pos)) {
        pos += 2;
        return element;
      }
      if (text[pos] === '>') {
        pos += 1;
        break;
      }
      const attrMatch = /^[^\s=/>]+/.exec(text.slice(pos, pos + 256));
      if (!attrMatch) throw fail(`The XML element <${name}> has a malformed attribute.`);
      const attrName = attrMatch[0];
      pos += attrName.length;
      while (pos < text.length && /\s/.test(text[pos] as string)) pos += 1;
      if (text[pos] !== '=') throw fail(`The XML attribute ${attrName} has no value.`);
      pos += 1;
      while (pos < text.length && /\s/.test(text[pos] as string)) pos += 1;
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") throw fail(`The XML attribute ${attrName} value is not quoted.`);
      const valueEnd = text.indexOf(quote, pos + 1);
      if (valueEnd === -1) throw fail(`The XML attribute ${attrName} value is unterminated.`);
      element.attrs[attrName] = decodeEntities(text.slice(pos + 1, valueEnd));
      pos = valueEnd + 1;
    }

    for (;;) {
      if (pos >= text.length) throw fail(`The XML element <${name}> is never closed.`);
      if (text.startsWith('</', pos)) {
        const end = text.indexOf('>', pos + 2);
        if (end === -1) throw fail('The XML has an unterminated closing tag.');
        const closing = text.slice(pos + 2, end).trim();
        if (closing !== name) {
          throw fail(`The XML closes <${closing}> where <${name}> was open, so the document is not well formed.`);
        }
        pos = end + 1;
        return element;
      }
      if (text.startsWith('<![CDATA[', pos)) {
        const end = text.indexOf(']]>', pos + 9);
        if (end === -1) throw fail('The XML has an unterminated CDATA section.');
        element.text += text.slice(pos + 9, end);
        pos = end + 3;
        continue;
      }
      if (text.startsWith('<!--', pos) || text.startsWith('<?', pos)) {
        skipMisc();
        continue;
      }
      if (text[pos] === '<') {
        element.children.push(parseElement(depth + 1));
        continue;
      }
      const nextTag = text.indexOf('<', pos);
      const chunk = nextTag === -1 ? text.slice(pos) : text.slice(pos, nextTag);
      element.text += decodeEntities(chunk);
      pos = nextTag === -1 ? text.length : nextTag;
    }
  };

  skipMisc();
  if (text[pos] !== '<' || text.startsWith('</', pos)) {
    throw fail('The XML has no root element.');
  }
  const root = parseElement(0);
  skipMisc();
  if (pos < text.length) {
    throw fail('The XML has content after its root element, so the document is not well formed.');
  }
  return root;
}

// All descendant elements with the given local name, in document order.
export function xmlFindAll(root: XmlElement, local: string): XmlElement[] {
  const found: XmlElement[] = [];
  const walk = (element: XmlElement): void => {
    for (const child of element.children) {
      if (child.local === local) found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
}

export function xmlChild(element: XmlElement, local: string): XmlElement | undefined {
  return element.children.find((child) => child.local === local);
}

export function xmlChildren(element: XmlElement, local: string): XmlElement[] {
  return element.children.filter((child) => child.local === local);
}

// The value of an attribute by local name, so "w:val" and "val" both
// answer a lookup for "val". Office parts prefix their attributes;
// uploads often do not.
export function xmlAttr(element: XmlElement, local: string): string | undefined {
  for (const [name, value] of Object.entries(element.attrs)) {
    const nameLocal = name.includes(':') ? (name.split(':').pop() as string) : name;
    if (nameLocal === local) return value;
  }
  return undefined;
}

// Every text node under the element, joined in document order. The
// element's own text segments are kept together at the front, which
// matches how Office runs split a sentence: the runs are children,
// and their order is the reading order.
export function xmlText(element: XmlElement): string {
  let out = element.text;
  for (const child of element.children) out += xmlText(child);
  return out;
}

// The element tree as plain data: attributes under "@name", repeated
// child names as arrays, an element with only text as that text (or a
// number or boolean when the text plainly is one).
export function xmlToData(element: XmlElement): unknown {
  const text = element.text.trim();
  if (element.children.length === 0 && Object.keys(element.attrs).length === 0) {
    return scalarFromText(text);
  }
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(element.attrs)) {
    out[`@${name}`] = scalarFromText(value.trim());
  }
  for (const child of element.children) {
    const value = xmlToData(child);
    const existing = out[child.local];
    if (existing === undefined) out[child.local] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[child.local] = [existing, value];
  }
  if (text !== '') out['#text'] = scalarFromText(text);
  return out;
}

export function scalarFromText(text: string): unknown {
  if (text === '') return '';
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(text)) {
    const value = Number(text);
    if (Number.isFinite(value)) return value;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  return text;
}
