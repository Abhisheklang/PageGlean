import { ScrapeError } from '../guard/errors.js';
import {
  parseXml,
  scalarFromText,
  xmlAttr,
  xmlChild,
  xmlChildren,
  xmlFindAll,
  xmlText,
  type XmlElement,
} from './xml.js';
import { readZip } from './zip.js';

// DOCX and XLSX reading on top of the ZIP and XML readers in this
// folder. Both formats are a ZIP of XML parts; the parts that carry
// the content are read and the rest (styles beyond heading names,
// themes, printer settings) is left alone. Macros are never run:
// a .docm or .xlsm is read for its document parts like the plain
// format, and its macro part is ignored, which the warnings say.

export interface OfficeOutcome {
  title: string | null;
  markdown: string;
  data?: unknown;
  warnings: string[];
}

const MAX_SHEET_ROWS = 10_000;
const MAX_SHEET_COLUMNS = 256;
const MAX_CELLS_TOTAL = 200_000;

function partText(parts: Map<string, Buffer>, name: string): string | null {
  const bytes = parts.get(name);
  return bytes ? bytes.toString('utf8') : null;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

export function markdownTable(rows: string[][]): string {
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0 || rows.length === 0) return '';
  const padded = rows.map((row) => {
    const cells = row.map(escapeTableCell);
    while (cells.length < width) cells.push('');
    return cells;
  });
  const [header, ...body] = padded as [string[], ...string[][]];
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
  ];
  return lines.join('\n');
}

function coreTitle(parts: Map<string, Buffer>): string | null {
  const core = partText(parts, 'docProps/core.xml');
  if (!core) return null;
  try {
    const root = parseXml(core);
    const title = xmlFindAll(root, 'title')[0];
    const text = title ? collapse(xmlText(title)) : '';
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

// --- DOCX ---------------------------------------------------------------

// Relationship ids to targets, for hyperlink addresses.
function docxRelationships(parts: Map<string, Buffer>): Map<string, string> {
  const rels = new Map<string, string>();
  const raw = partText(parts, 'word/_rels/document.xml.rels');
  if (!raw) return rels;
  try {
    for (const rel of xmlFindAll(parseXml(raw), 'Relationship')) {
      const id = rel.attrs.Id;
      const target = rel.attrs.Target;
      if (id && target) rels.set(id, target);
    }
  } catch {
    // Links lose their addresses; the text still reads.
  }
  return rels;
}

function docxRunText(run: XmlElement): string {
  let out = '';
  const walk = (element: XmlElement): void => {
    for (const child of element.children) {
      if (child.local === 't') out += xmlText(child);
      else if (child.local === 'tab') out += '\t';
      else if (child.local === 'br' || child.local === 'cr') out += '\n';
      else walk(child);
    }
  };
  walk(run);
  const properties = xmlChild(run, 'rPr');
  const bold = properties ? xmlChild(properties, 'b') !== undefined : false;
  const italic = properties ? xmlChild(properties, 'i') !== undefined : false;
  const text = out;
  if (text.trim() === '') return text;
  if (bold && italic) return `***${text.trim()}***`;
  if (bold) return `**${text.trim()}**`;
  if (italic) return `*${text.trim()}*`;
  return text;
}

function docxParagraphText(paragraph: XmlElement, rels: Map<string, string>): string {
  let out = '';
  const walk = (element: XmlElement): void => {
    for (const child of element.children) {
      if (child.local === 'r') out += docxRunText(child);
      else if (child.local === 'hyperlink') {
        const inner = docxParagraphText(child, rels).trim();
        const id = xmlAttr(child, 'id');
        const target = id ? rels.get(id) : undefined;
        out += target && /^https?:\/\//i.test(target) && inner ? `[${inner}](${target})` : inner;
      } else if (child.local === 'smartTag' || child.local === 'ins') walk(child);
      // Bookmarks, proofing markers and field instructions carry no
      // reading text and are skipped.
    }
  };
  walk(paragraph);
  return out.replace(/[ \t]+/g, ' ').trim();
}

function docxParagraphBlock(paragraph: XmlElement, rels: Map<string, string>): string | null {
  const text = docxParagraphText(paragraph, rels);
  if (text === '') return null;
  const properties = xmlChild(paragraph, 'pPr');
  const style = properties ? xmlChild(properties, 'pStyle') : undefined;
  const styleName = style ? (xmlAttr(style, 'val') ?? '') : '';
  const heading = /^Heading\s*([1-6])$/i.exec(styleName.replace(/[-_]/g, ' ')) ??
    /^heading([1-6])$/i.exec(styleName);
  if (heading) return `${'#'.repeat(Number(heading[1]))} ${text.replace(/\*\*/g, '')}`;
  if (/^Title$/i.test(styleName)) return `# ${text.replace(/\*\*/g, '')}`;
  if (/^Quote/i.test(styleName)) return `> ${text}`;
  const numbered = properties ? xmlChild(properties, 'numPr') : undefined;
  if (numbered) {
    const level = xmlChild(numbered, 'ilvl');
    const indent = Math.min(4, Math.max(0, Number(level ? xmlAttr(level, 'val') : 0) || 0));
    return `${'  '.repeat(indent)}- ${text}`;
  }
  return text;
}

function docxTableBlock(table: XmlElement, rels: Map<string, string>): string | null {
  const rows: string[][] = [];
  for (const row of xmlChildren(table, 'tr')) {
    const cells: string[] = [];
    for (const cell of xmlChildren(row, 'tc')) {
      const paragraphs = xmlChildren(cell, 'p')
        .map((paragraph) => docxParagraphText(paragraph, rels))
        .filter((text) => text !== '');
      cells.push(paragraphs.join(' '));
    }
    if (cells.some((cell) => cell !== '')) rows.push(cells);
  }
  if (rows.length === 0) return null;
  return markdownTable(rows);
}

export function parseDocx(data: Buffer): OfficeOutcome {
  const parts = readZip(data);
  const documentXml = partText(parts, 'word/document.xml');
  if (!documentXml) {
    throw new ScrapeError(
      'PARSE_FAILED',
      'The file is a ZIP archive but holds no Word document part (word/document.xml), so it is not a DOCX PageGlean can read.',
      422,
    );
  }
  const warnings: string[] = [];
  if ([...parts.keys()].some((name) => /vbaProject/i.test(name))) {
    warnings.push('The document carries macros. They were not run; only the document text was read.');
  }
  const rels = docxRelationships(parts);
  const root = parseXml(documentXml);
  const body = xmlFindAll(root, 'body')[0] ?? root;
  const blocks: string[] = [];
  for (const child of body.children) {
    const block =
      child.local === 'p'
        ? docxParagraphBlock(child, rels)
        : child.local === 'tbl'
          ? docxTableBlock(child, rels)
          : null;
    if (block) blocks.push(block);
  }
  const footnotesXml = partText(parts, 'word/footnotes.xml');
  if (footnotesXml) {
    try {
      const notes = xmlFindAll(parseXml(footnotesXml), 'footnote')
        .map((note) => collapse(xmlText(note)))
        .filter((text) => text !== '');
      if (notes.length > 0) {
        blocks.push('## Footnotes');
        notes.forEach((note, index) => blocks.push(`${index + 1}. ${note}`));
      }
    } catch {
      warnings.push('The document footnotes could not be read; the main text is complete.');
    }
  }
  const markdown = blocks.join('\n\n').trim();
  if (markdown === '') warnings.push('No text was found in the document.');
  return { title: coreTitle(parts), markdown, warnings };
}

// --- XLSX ---------------------------------------------------------------

// Column letters to a zero-based index: A is 0, Z is 25, AA is 26.
export function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/i.exec(reference)?.[0] ?? '';
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + (letter.charCodeAt(0) - 64);
  }
  return index - 1;
}

// Excel stores dates as days since 1899-12-30 (with its leap-year
// bug baked into that epoch). A cell is a date when its style's
// number format is a date format; the value then reads as ISO.
function excelDateToIso(days: number): string {
  const ms = Math.round((days - 25569) * 86_400_000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(days);
  return days % 1 === 0 ? date.toISOString().slice(0, 10) : date.toISOString();
}

const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 36, 45, 46, 47, 50, 57,
]);

function dateStyleIndexes(parts: Map<string, Buffer>): Set<number> {
  const dateStyles = new Set<number>();
  const raw = partText(parts, 'xl/styles.xml');
  if (!raw) return dateStyles;
  try {
    const root = parseXml(raw);
    const customFormats = new Map<number, string>();
    for (const format of xmlFindAll(root, 'numFmt')) {
      const id = Number(xmlAttr(format, 'numFmtId'));
      const code = xmlAttr(format, 'formatCode') ?? '';
      if (Number.isFinite(id)) customFormats.set(id, code);
    }
    const cellXfs = xmlFindAll(root, 'cellXfs')[0];
    if (!cellXfs) return dateStyles;
    xmlChildren(cellXfs, 'xf').forEach((xf, index) => {
      const formatId = Number(xmlAttr(xf, 'numFmtId') ?? 0);
      const code = customFormats.get(formatId) ?? '';
      const looksLikeDate =
        BUILTIN_DATE_FORMATS.has(formatId) ||
        /(^|[^a-z])(yyyy|yy|dd|d|hh|ss)([^a-z]|$)/i.test(code.replace(/"[^"]*"/g, ''));
      if (looksLikeDate) dateStyles.add(index);
    });
  } catch {
    // Dates then read as their serial numbers; values are not lost.
  }
  return dateStyles;
}

interface SheetRef {
  name: string;
  part: string;
}

function workbookSheets(parts: Map<string, Buffer>): SheetRef[] {
  const workbook = partText(parts, 'xl/workbook.xml');
  if (!workbook) {
    throw new ScrapeError(
      'PARSE_FAILED',
      'The file is a ZIP archive but holds no workbook part (xl/workbook.xml), so it is not an XLSX PageGlean can read.',
      422,
    );
  }
  const rels = new Map<string, string>();
  const relsRaw = partText(parts, 'xl/_rels/workbook.xml.rels');
  if (relsRaw) {
    try {
      for (const rel of xmlFindAll(parseXml(relsRaw), 'Relationship')) {
        if (rel.attrs.Id && rel.attrs.Target) rels.set(rel.attrs.Id, rel.attrs.Target);
      }
    } catch {
      // Sheet parts then fall back to their usual names below.
    }
  }
  const sheets: SheetRef[] = [];
  const root = parseXml(workbook);
  xmlFindAll(root, 'sheet').forEach((sheet, index) => {
    const name = xmlAttr(sheet, 'name') ?? `Sheet ${index + 1}`;
    const relId = xmlAttr(sheet, 'id');
    let target = relId ? rels.get(relId) : undefined;
    if (!target) target = `worksheets/sheet${index + 1}.xml`;
    const part = target.startsWith('/')
      ? target.slice(1)
      : target.startsWith('xl/')
        ? target
        : `xl/${target.replace(/^\.\//, '')}`;
    sheets.push({ name, part });
  });
  return sheets;
}

export interface SheetData {
  name: string;
  rows: unknown[][];
}

export function parseXlsx(data: Buffer): OfficeOutcome {
  const parts = readZip(data);
  const warnings: string[] = [];
  if ([...parts.keys()].some((name) => /vbaProject/i.test(name))) {
    warnings.push('The workbook carries macros. They were not run; only cell values were read.');
  }
  const sharedStrings: string[] = [];
  const sharedRaw = partText(parts, 'xl/sharedStrings.xml');
  if (sharedRaw) {
    for (const item of xmlFindAll(parseXml(sharedRaw), 'si')) {
      sharedStrings.push(xmlFindAll(item, 't').map((t) => xmlText(t)).join(''));
    }
  }
  const dateStyles = dateStyleIndexes(parts);
  const sheets: SheetData[] = [];
  const blocks: string[] = [];
  let cellsTotal = 0;

  for (const sheet of workbookSheets(parts)) {
    const raw = partText(parts, sheet.part);
    if (!raw) {
      warnings.push(`The sheet "${sheet.name}" could not be found in the workbook and was skipped.`);
      continue;
    }
    const root = parseXml(raw);
    const rows: unknown[][] = [];
    for (const rowElement of xmlFindAll(root, 'row')) {
      if (rows.length >= MAX_SHEET_ROWS) {
        warnings.push(`The sheet "${sheet.name}" has more than ${MAX_SHEET_ROWS} rows; only the first ${MAX_SHEET_ROWS} were read.`);
        break;
      }
      const row: unknown[] = [];
      for (const cell of xmlChildren(rowElement, 'c')) {
        cellsTotal += 1;
        if (cellsTotal > MAX_CELLS_TOTAL) {
          throw new ScrapeError(
            'PARSE_FAILED',
            `The workbook holds more than ${MAX_CELLS_TOTAL} cells, so PageGlean will not read it. Split it into smaller workbooks.`,
            422,
          );
        }
        const reference = xmlAttr(cell, 'r') ?? '';
        let index = reference ? columnIndex(reference) : row.length;
        if (index < 0 || index >= MAX_SHEET_COLUMNS) continue;
        while (row.length <= index) row.push(null);
        const type = xmlAttr(cell, 't') ?? 'n';
        const valueElement = xmlChild(cell, 'v');
        const rawValue = valueElement ? xmlText(valueElement) : '';
        let value: unknown = null;
        if (type === 's') {
          value = sharedStrings[Number(rawValue)] ?? '';
        } else if (type === 'inlineStr') {
          const inline = xmlChild(cell, 'is');
          value = inline ? xmlFindAll(inline, 't').map((t) => xmlText(t)).join('') : '';
        } else if (type === 'str' || type === 'e') {
          value = rawValue;
        } else if (type === 'b') {
          value = rawValue === '1' || rawValue.toLowerCase() === 'true';
        } else if (rawValue !== '') {
          const numeric = Number(rawValue);
          const styleIndex = Number(xmlAttr(cell, 's') ?? -1);
          value = Number.isFinite(numeric)
            ? dateStyles.has(styleIndex)
              ? excelDateToIso(numeric)
              : numeric
            : scalarFromText(rawValue);
        }
        // A formula cell carries its last calculated value in <v>,
        // which is what was read above. The formula itself is not
        // evaluated: PageGlean reads values, it does not run the
        // workbook's calculations.
        row[index] = value;
      }
      while (row.length > 0 && row[row.length - 1] === null) row.pop();
      rows.push(row);
    }
    while (rows.length > 0 && (rows[rows.length - 1] as unknown[]).length === 0) rows.pop();
    sheets.push({ name: sheet.name, rows });
    blocks.push(`## ${sheet.name}`);
    const table = markdownTable(
      rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? '' : String(cell)))),
    );
    blocks.push(table === '' ? '(empty sheet)' : table);
  }

  return {
    title: coreTitle(parts),
    markdown: blocks.join('\n\n').trim(),
    data: { sheets },
    warnings,
  };
}
