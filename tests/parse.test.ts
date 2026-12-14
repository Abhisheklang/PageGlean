import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ARTICLE_HTML } from './pages.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// Builds a small, valid one-page PDF in the test: a title line, a
// three-column table laid out by text position, and a closing line. The
// cross-reference table is computed from the real byte offsets, so the
// file is a genuine PDF that any reader can open, not a stub shaped to
// please the parser.
function buildFixturePdf(): Buffer {
  const lines: string[] = [
    'BT /F1 16 Tf 1 0 0 1 50 700 Tm (Fixture Document Title) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 50 660 Tm (Name) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 200 660 Tm (Diameter) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 350 660 Tm (Moons) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 50 640 Tm (Earth) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 200 640 Tm (12742) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 350 640 Tm (1) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 50 620 Tm (Mars) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 200 620 Tm (6779) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 350 620 Tm (2) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 50 580 Tm (A closing line of plain text.) Tj ET',
  ];
  const content = lines.join('\n');
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

let app: RunningApp;
let smallApp: RunningApp;

beforeAll(async () => {
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-parse-')),
    }),
  );
  smallApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      parseMaxBytes: 1024,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-parse-small-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await smallApp.close();
});

async function postFile(
  baseUrl: string,
  body: Buffer | string,
  contentType: string,
  filename?: string,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}/api/parse`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      ...(filename ? { 'x-filename': filename } : {}),
    },
    body,
  });
  return { status: response.status, json: await response.json() };
}

describe('file parsing', () => {
  it('turns a PDF into markdown with its table intact', async () => {
    const { status, json } = await postFile(
      app.baseUrl,
      buildFixturePdf(),
      'application/pdf',
      'planets.pdf',
    );
    expect(status).toBe(200);
    expect(json.format).toBe('pdf');
    expect(json.pages).toBe(1);
    expect(json.markdown).toContain('Fixture Document Title');
    expect(json.markdown).toContain('| Name | Diameter | Moons |');
    expect(json.markdown).toContain('| Earth | 12742 | 1 |');
    expect(json.markdown).toContain('| Mars | 6779 | 2 |');
    expect(json.markdown).toContain('A closing line of plain text.');
  });

  it('turns an HTML file into markdown', async () => {
    const { status, json } = await postFile(app.baseUrl, ARTICLE_HTML, 'text/html', 'page.html');
    expect(status).toBe(200);
    expect(json.format).toBe('html');
    expect(json.markdown).toContain('Gardens of the North');
    expect(json.markdown).not.toContain('accept cookies');
  });

  it('returns a plain text file as markdown', async () => {
    const { status, json } = await postFile(
      app.baseUrl,
      'Some plain notes.\nWritten in a text file.',
      'text/plain',
      'notes.txt',
    );
    expect(status).toBe(200);
    expect(json.format).toBe('text');
    expect(json.title).toBe('notes');
    expect(json.markdown).toContain('Some plain notes.');
  });

  it('answers an image with the plain OCR configuration error when no provider is set', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const { status, json } = await postFile(app.baseUrl, png, 'image/png', 'photo.png');
    expect(status).toBe(501);
    expect(json.error.code).toBe('OCR_NOT_CONFIGURED');
    expect(json.error.message).toContain('PAGEGLEAN_OCR_BASE_URL');
  });

  it('rejects a file type it does not handle, by name', async () => {
    const binary = Buffer.from([0x00, 0x01, 0x02, 0x00, 0x03, 0x00, 0x04]);
    const { status, json } = await postFile(app.baseUrl, binary, 'application/octet-stream', 'thing.bin');
    expect(status).toBe(415);
    expect(json.error.code).toBe('UNSUPPORTED_FILE');
    expect(json.error.message).toContain('PDF');
    expect(json.error.message).toContain('DOCX');
  });

  it('reports a damaged PDF instead of guessing', async () => {
    const { status, json } = await postFile(
      app.baseUrl,
      '%PDF-1.4 this is not really a pdf at all',
      'application/pdf',
      'broken.pdf',
    );
    expect(status).toBe(422);
    expect(json.error.code).toBe('PARSE_FAILED');
  });

  it('refuses an empty upload', async () => {
    const response = await fetch(`${app.baseUrl}/api/parse`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '',
    });
    expect(response.status).toBe(400);
    const json: any = await response.json();
    expect(json.error.code).toBe('EMPTY_FILE');
  });

  it('refuses a file past the size limit', async () => {
    const { status, json } = await postFile(
      smallApp.baseUrl,
      'x'.repeat(2048),
      'text/plain',
      'big.txt',
    );
    expect(status).toBe(413);
    expect(json.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('answers 405 to a GET', async () => {
    const response = await fetch(`${app.baseUrl}/api/parse`);
    expect(response.status).toBe(405);
  });
});
