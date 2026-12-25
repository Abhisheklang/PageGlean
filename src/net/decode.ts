// Turning fetched bytes into text with the charset the response
// actually declares. The header wins, then a meta charset in the
// first bytes of an HTML body, then UTF-8. Labels go through
// TextDecoder, which knows the WHATWG label set: iso-8859-1 and
// latin1 decode as windows-1252, and shift_jis, gbk, euc-kr and
// friends decode as themselves. An unknown label falls back to
// UTF-8 instead of failing the scrape. A byte order mark for
// UTF-8 or UTF-16 wins over every declaration, as browsers do.

function charsetFromContentType(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return match?.[1] ?? null;
}

function charsetFromMeta(bytes: Buffer): string | null {
  // The meta declaration lives in the first 1024 bytes by the HTML
  // standard. Reading that head as latin1 keeps every byte visible
  // to the search whatever the real encoding is, because the tag
  // itself is ASCII in every encoding PageGlean can decode.
  const head = bytes.subarray(0, 1024).toString('latin1');
  const xmlDecl = /<\?xml\s[^>]*?encoding\s*=\s*["']([^\s"']+)["']/i.exec(head);
  if (xmlDecl?.[1]) return xmlDecl[1];
  const direct = /<meta\s[^>]*?charset\s*=\s*["']?\s*([^\s"'/>;]+)/i.exec(head);
  if (direct?.[1]) return direct[1];
  const httpEquiv =
    /<meta\s[^>]*?http-equiv\s*=\s*["']?content-type["']?[^>]*?content\s*=\s*["'][^"']*?charset\s*=\s*([^\s"';]+)/i.exec(
      head,
    );
  return httpEquiv?.[1] ?? null;
}

export function declaredCharset(bytes: Buffer, contentType: string): string | null {
  return charsetFromContentType(contentType) ?? charsetFromMeta(bytes);
}

export function decodeBody(bytes: Buffer, contentType = ''): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  const label = declaredCharset(bytes, contentType);
  if (label) {
    try {
      return new TextDecoder(label, { fatal: false }).decode(bytes);
    } catch {
      // An unknown charset label: UTF-8 below, not a failed scrape.
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

// Whether the bytes look like a binary file rather than text: a
// NUL byte in the first chunk, outside a UTF-16 body where NULs
// are ordinary. The content type is judged by the caller.
export function looksBinary(bytes: Buffer, contentType = ''): boolean {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return false;
  }
  const label = (declaredCharset(bytes, contentType) ?? '').toLowerCase();
  if (label.startsWith('utf-16')) return false;
  return bytes.subarray(0, 8192).includes(0);
}
