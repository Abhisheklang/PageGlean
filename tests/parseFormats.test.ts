import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseFile } from '../src/parse/parseFile.js';
import { parseRemoteUrl } from '../src/parse/remote.js';
import { crc32, readZip } from '../src/parse/zip.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// File inputs beyond PDF/HTML/text: DOCX, XLSX, CSV, XML, JSON,
// images through the OCR hook, per-page PDF output, scanned-PDF OCR,
// and remote files. Office fixtures are real ZIP archives built here
// with correct CRCs, so the reader is exercised the way a genuine
// Office file exercises it.

export function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const comp = deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

const DOCX = makeZip({
  'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="urn:x" xmlns:r="urn:r"><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>
    <w:p><w:r><w:t>Sales rose. See </w:t></w:r><w:hyperlink r:id="rId1"><w:r><w:t>the site</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>First point</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body></w:document>`,
  'word/_rels/document.xml.rels':
    '<Relationships><Relationship Id="rId1" Target="https://example.com/report"/></Relationships>',
  'docProps/core.xml':
    '<cp:coreProperties xmlns:dc="urn:dc"><dc:title>My Report</dc:title></cp:coreProperties>',
});

const XLSX = makeZip({
  'xl/workbook.xml':
    '<workbook xmlns:r="urn:r"><sheets><sheet name="Planets" r:id="rId1"/><sheet name="Notes" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml':
    '<sst><si><t>Name</t></si><si><t>Moons</t></si><si><t>Earth</t></si><si><t>When</t></si></sst>',
  'xl/styles.xml':
    '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>3</v></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1</v></c><c r="C2" s="1"><v>45658</v></c><c r="D2" t="b"><v>1</v></c></row>
  </sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml':
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hello</t></is></c></row></sheetData></worksheet>',
});

// A genuine multi-page PDF, built with computed cross-references.
// A page with no lines is a scanned page: no text layer at all.
function buildPdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((lines, index) => {
    const content = lines
      .map((line, lineIndex) => `BT /F1 12 Tf 1 0 0 1 50 ${700 - lineIndex * 20} Tm (${line}) Tj ET`)
      .join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

describe('office and data file parsing', () => {
  it('reads a DOCX: headings, links, lists, tables, core title', async () => {
    const outcome = await parseFile(DOCX, { filename: 'report.docx' });
    expect(outcome.format).toBe('docx');
    expect(outcome.title).toBe('My Report');
    expect(outcome.markdown).toContain('# Quarterly Report');
    expect(outcome.markdown).toContain('[the site](https://example.com/report)');
    expect(outcome.markdown).toContain('- First point');
    expect(outcome.markdown).toContain('| North | 42 |');
  });

  it('reads an XLSX: sheets, shared strings, dates, booleans, cell data', async () => {
    const outcome = await parseFile(XLSX, { filename: 'planets.xlsx' });
    expect(outcome.format).toBe('xlsx');
    expect(outcome.markdown).toContain('## Planets');
    expect(outcome.markdown).toContain('| Earth | 1 | 2025-01-01 | true |');
    expect(outcome.markdown).toContain('## Notes');
    const data = outcome.data as { sheets: Array<{ name: string; rows: unknown[][] }> };
    expect(data.sheets[0]?.rows[1]).toEqual(['Earth', 1, '2025-01-01', true]);
  });

  it('detects an Office file by its parts when the name says nothing', async () => {
    const outcome = await parseFile(DOCX, { filename: 'download.bin' });
    expect(outcome.format).toBe('docx');
  });

  it('refuses a ZIP that is not an Office file, by name', async () => {
    const zip = makeZip({ 'hello.txt': 'hi' });
    await expect(parseFile(zip, { filename: 'archive.zip' })).rejects.toThrow(/not a Word or Excel/);
  });

  it('refuses a zip bomb by expansion ratio and by total size', async () => {
    const bomb = makeZip({ 'word/document.xml': 'a'.repeat(3 * 1024 * 1024) });
    await expect(parseFile(bomb, { filename: 'bomb.docx' })).rejects.toThrow(/zip bomb|expands/);
    expect(() => readZip(bomb, { maxEntries: 10, maxEntryBytes: 1024, maxTotalBytes: 2048, maxRatio: 200 })).toThrow(
      /expands/,
    );
  });

  it('refuses an archive entry that climbs outside the archive', async () => {
    const evil = makeZip({ '../word/document.xml': '<x/>' });
    await expect(parseFile(evil, { filename: 'evil.docx' })).rejects.toThrow(/climbs outside/);
  });

  it('parses CSV with quoted fields and a sniffed delimiter', async () => {
    const outcome = await parseFile(
      Buffer.from('name;note\n"Boots; red";"say ""hi""\nthere"\nHat;plain\n'),
      { filename: 'items.csv' },
    );
    expect(outcome.format).toBe('csv');
    expect(outcome.markdown).toContain('| Boots; red |');
    const data = outcome.data as { delimiter: string; rows: Array<Record<string, string>> };
    expect(data.delimiter).toBe(';');
    expect(data.rows[0]?.note).toBe('say "hi"\nthere');
    expect(data.rows).toHaveLength(2);
  });

  it('parses JSON records into a table and keeps the data', async () => {
    const outcome = await parseFile(
      Buffer.from('[{"name":"Boots","price":129.95},{"name":"Hat","price":25}]'),
      { filename: 'items.json' },
    );
    expect(outcome.format).toBe('json');
    expect(outcome.markdown).toContain('| Boots | 129.95 |');
    expect(outcome.data).toEqual([
      { name: 'Boots', price: 129.95 },
      { name: 'Hat', price: 25 },
    ]);
  });

  it('refuses JSON that does not parse', async () => {
    await expect(parseFile(Buffer.from('{"a":1,}'), { filename: 'bad.json' })).rejects.toThrow(
      /does not parse as JSON/,
    );
  });

  it('parses XML into markdown and data, refusing declared entities', async () => {
    const outcome = await parseFile(
      Buffer.from('<catalog><book id="1"><title>Dune</title><price>9.5</price></book></catalog>'),
      { filename: 'books.xml' },
    );
    expect(outcome.format).toBe('xml');
    expect(outcome.data).toEqual({ catalog: { book: { '@id': 1, title: 'Dune', price: 9.5 } } });
    await expect(
      parseFile(
        Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e "boom">]><x>&e;</x>'),
        { filename: 'evil.xml' },
      ),
    ).rejects.toThrow(/declares its own entities/);
  });
});

describe('PDF pages and OCR hooks', () => {
  const twoPages = buildPdf([['First page words'], ['Second page words']]);

  it('returns per-page markdown and honours page selection', async () => {
    const all = await parseFile(twoPages, { filename: 'doc.pdf', perPage: true });
    expect(all.pages).toBe(2);
    expect(all.pageTexts).toHaveLength(2);
    expect(all.pageTexts?.[1]?.markdown).toContain('Second page words');

    const second = await parseFile(twoPages, { filename: 'doc.pdf', pages: [2, 9], perPage: true });
    expect(second.markdown).toContain('Second page words');
    expect(second.markdown).not.toContain('First page words');
    expect(second.pageTexts).toEqual([{ page: 2, markdown: expect.stringContaining('Second') }]);
    expect(second.warnings.join(' ')).toContain('outside this PDF');
  });

  it('reads a scanned PDF through the OCR hook and labels it', async () => {
    const scanned = buildPdf([[]]);
    const outcome = await parseFile(scanned, {
      filename: 'scan.pdf',
      visionHook: async (data, mime, mode) => {
        expect(mime).toBe('application/pdf');
        expect(mode).toBe('ocr');
        expect(data.length).toBeGreaterThan(0);
        return { text: 'Words from the scan', model: 'stub-vision' };
      },
    });
    expect(outcome.markdown).toBe('Words from the scan');
    expect(outcome.vision).toEqual({ mode: 'ocr', model: 'stub-vision' });
    expect(outcome.warnings.join(' ')).toContain('OCR provider');
  });

  it('warns plainly on a scan with no OCR configured, and errors when OCR is demanded', async () => {
    const scanned = buildPdf([[]]);
    const warned = await parseFile(scanned, { filename: 'scan.pdf' });
    expect(warned.markdown).toBe('');
    expect(warned.warnings.join(' ')).toContain('PAGEGLEAN_OCR_BASE_URL');
    await expect(parseFile(scanned, { filename: 'scan.pdf', ocr: true })).rejects.toMatchObject({
      code: 'OCR_NOT_CONFIGURED',
      httpStatus: 501,
    });
  });

  it('reads an image through the hook, OCR or caption, and errors honestly without one', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    await expect(parseFile(png, { filename: 'sign.png' })).rejects.toMatchObject({
      code: 'OCR_NOT_CONFIGURED',
    });
    const caption = await parseFile(png, {
      filename: 'sign.png',
      mode: 'caption',
      visionHook: async (_data, mime, mode) => {
        expect(mime).toBe('image/png');
        expect(mode).toBe('caption');
        return { text: 'A wooden sign.', model: 'stub-vision' };
      },
    });
    expect(caption.format).toBe('image');
    expect(caption.markdown).toBe('A wooden sign.');
    expect(caption.vision?.mode).toBe('caption');
  });
});

describe('the parse endpoint with the new inputs', () => {
  let app: RunningApp;
  let fileServer: Server;
  let fileBase = '';
  let visionServer: Server;
  let visionAuth: string | undefined;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    fileServer = createServer((request, response) => {
      if (request.url === '/report.pdf') {
        response.writeHead(200, { 'content-type': 'application/pdf' });
        response.end(buildPdf([['Remote document words']]));
      } else if (request.url === '/items.csv') {
        response.writeHead(200, { 'content-type': 'text/csv' });
        response.end('name,price\nBoots,129.95\n');
      } else {
        response.writeHead(404);
        response.end('no');
      }
    });
    await new Promise<void>((resolve) => fileServer.listen(0, '127.0.0.1', resolve));
    const fileAddress = fileServer.address();
    fileBase = `http://127.0.0.1:${typeof fileAddress === 'object' && fileAddress ? fileAddress.port : 0}`;

    visionServer = createServer((request, response) => {
      visionAuth = request.headers.authorization;
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(chunk as Buffer));
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ choices: [{ message: { content: 'Text the provider read' } }] }),
        );
      });
    });
    await new Promise<void>((resolve) => visionServer.listen(0, '127.0.0.1', resolve));
    const visionAddress = visionServer.address();
    const visionPort = typeof visionAddress === 'object' && visionAddress ? visionAddress.port : 0;
    process.env.PAGEGLEAN_OCR_BASE_URL = `http://127.0.0.1:${visionPort}/v1`;
    process.env.PAGEGLEAN_OCR_MODEL = 'stub-vision';
    delete process.env.PAGEGLEAN_OCR_API_KEY;

    app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-parse-formats-')),
      }),
    );
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve) => fileServer.close(() => resolve()));
    await new Promise<void>((resolve) => visionServer.close(() => resolve()));
    process.env = savedEnv;
  });

  it('parses an uploaded DOCX', async () => {
    const response = await fetch(`${app.baseUrl}/api/parse`, {
      method: 'POST',
      headers: {
        'content-type':
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'x-filename': 'report.docx',
      },
      body: DOCX,
    });
    const json: any = await response.json();
    expect(response.status).toBe(200);
    expect(json.format).toBe('docx');
    expect(json.markdown).toContain('Quarterly Report');
  });

  it('parses a remote PDF through the JSON url form', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/parse', {
      url: `${fileBase}/report.pdf`,
      perPage: true,
    });
    expect(status).toBe(200);
    expect(json.format).toBe('pdf');
    expect(json.markdown).toContain('Remote document words');
    expect(json.finalUrl).toBe(`${fileBase}/report.pdf`);
    expect(json.pageTexts).toHaveLength(1);
  });

  it('parses raw HTML through the JSON html form, resolving links', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/parse', {
      html: '<html><head><title>Hi</title></head><body><article><h1>Hi</h1><p>Words and a <a href="/docs">link</a> with enough text around it to read as an article body for the cleaner.</p></article></body></html>',
      baseUrl: 'https://example.com/page',
    });
    expect(status).toBe(200);
    expect(json.format).toBe('html');
    expect(json.markdown).toContain('https://example.com/docs');
  });

  it('sends a caller OCR key to the operator endpoint for an image', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const response = await fetch(`${app.baseUrl}/api/parse`, {
      method: 'POST',
      headers: {
        'content-type': 'image/png',
        'x-filename': 'sign.png',
        'x-ocr-api-key': 'caller-key-123',
      },
      body: png,
    });
    const json: any = await response.json();
    expect(response.status).toBe(200);
    expect(json.markdown).toBe('Text the provider read');
    expect(json.vision).toEqual({ mode: 'ocr', model: 'stub-vision' });
    expect(visionAuth).toBe('Bearer caller-key-123');
  });

  it('selects PDF pages by query parameter on an upload', async () => {
    const response = await fetch(`${app.baseUrl}/api/parse?pages=2&perPage=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'doc.pdf' },
      body: buildPdf([['First page words'], ['Second page words']]),
    });
    const json: any = await response.json();
    expect(json.markdown).toContain('Second page words');
    expect(json.markdown).not.toContain('First page words');
  });

  it('parses a remote CSV through parseRemoteUrl directly', async () => {
    const config = testConfig({ allowPrivateAddresses: true });
    const outcome = await parseRemoteUrl(`${fileBase}/items.csv`, config);
    expect(outcome.format).toBe('csv');
    expect(outcome.markdown).toContain('Boots');
  });
});
