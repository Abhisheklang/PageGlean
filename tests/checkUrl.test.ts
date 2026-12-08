import { describe, expect, it } from 'vitest';
import { assertFetchable } from '../src/guard/checkUrl.js';
import { ScrapeError } from '../src/guard/errors.js';

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof ScrapeError) return error.code;
    throw error;
  }
}

describe('assertFetchable', () => {
  it('blocks a loopback literal', async () => {
    await expect(codeOf(assertFetchable('http://127.0.0.1:8080/x', { allowPrivate: false }))).resolves.toBe(
      'BLOCKED_ADDRESS',
    );
  });

  it('blocks a private literal', async () => {
    await expect(codeOf(assertFetchable('http://10.1.2.3/', { allowPrivate: false }))).resolves.toBe(
      'BLOCKED_ADDRESS',
    );
  });

  it('blocks an IPv6 loopback literal', async () => {
    await expect(codeOf(assertFetchable('http://[::1]/', { allowPrivate: false }))).resolves.toBe(
      'BLOCKED_ADDRESS',
    );
  });

  it('blocks the link-local metadata address', async () => {
    await expect(
      codeOf(assertFetchable('http://169.254.169.254/latest/meta-data', { allowPrivate: false })),
    ).resolves.toBe('BLOCKED_ADDRESS');
  });

  it('rejects non-http schemes', async () => {
    await expect(codeOf(assertFetchable('ftp://example.com/file', { allowPrivate: false }))).resolves.toBe(
      'INVALID_URL',
    );
    await expect(codeOf(assertFetchable('file:///etc/passwd', { allowPrivate: false }))).resolves.toBe(
      'INVALID_URL',
    );
  });

  it('rejects text that is not a URL', async () => {
    await expect(codeOf(assertFetchable('not a url', { allowPrivate: false }))).resolves.toBe('INVALID_URL');
  });

  it('blocks a hostname that resolves to a private address', async () => {
    const lookupFn = async () => ['192.168.1.10'];
    await expect(
      codeOf(assertFetchable('http://intranet.example/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('BLOCKED_ADDRESS');
  });

  it('blocks a hostname when any answer is private', async () => {
    const lookupFn = async () => ['93.184.216.34', '10.0.0.1'];
    await expect(
      codeOf(assertFetchable('http://mixed.example/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('BLOCKED_ADDRESS');
  });

  it('allows a hostname that resolves to public addresses', async () => {
    const lookupFn = async () => ['93.184.216.34'];
    const url = await assertFetchable('https://example.com/page', { allowPrivate: false, lookupFn });
    expect(url.hostname).toBe('example.com');
  });

  it('allows private addresses when the flag is set', async () => {
    const url = await assertFetchable('http://127.0.0.1:3000/', { allowPrivate: true });
    expect(url.hostname).toBe('127.0.0.1');
  });

  it('rejects a URL with credentials in it', async () => {
    const lookupFn = async () => ['93.184.216.34'];
    await expect(
      codeOf(assertFetchable('http://user:pass@public.example/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('INVALID_URL');
  });

  it('blocks ports other than 80 and 443', async () => {
    const lookupFn = async () => ['93.184.216.34'];
    await expect(
      codeOf(assertFetchable('http://public.example:8080/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('BLOCKED_ADDRESS');
    await expect(
      codeOf(assertFetchable('http://public.example:22/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('BLOCKED_ADDRESS');
    // The default port is allowed (the URL parser normalises it away).
    const url = await assertFetchable('https://public.example:443/', { allowPrivate: false, lookupFn });
    expect(url.hostname).toBe('public.example');
  });

  it('blocks internal names even when DNS answers are public', async () => {
    const lookupFn = async () => ['93.184.216.34'];
    for (const raw of [
      'http://localhost/',
      'http://printer.local/',
      'http://nas.home.arpa/',
      'http://metadata.google.internal/',
    ]) {
      await expect(codeOf(assertFetchable(raw, { allowPrivate: false, lookupFn }))).resolves.toBe(
        'BLOCKED_ADDRESS',
      );
    }
  });

  it('rejects backslashes and control characters before parsing', async () => {
    await expect(
      codeOf(assertFetchable('http://example.com\\@127.0.0.1/', { allowPrivate: false })),
    ).resolves.toBe('INVALID_URL');
    await expect(
      codeOf(assertFetchable('http://example.com/\tpath', { allowPrivate: false })),
    ).resolves.toBe('INVALID_URL');
  });

  it('rejects a percent encoded host', async () => {
    await expect(
      codeOf(assertFetchable('http://%31%32%37.0.0.1/', { allowPrivate: false })),
    ).resolves.toBe('INVALID_URL');
  });

  it('keeps a trailing dot host on the written rule: the parsed name is what is resolved and checked', async () => {
    const publicLookup = async () => ['93.184.216.34'];
    const url = await assertFetchable('http://example.com./', { allowPrivate: false, lookupFn: publicLookup });
    expect(url.hostname).toBe('example.com.');
    const privateLookup = async () => ['10.0.0.1'];
    await expect(
      codeOf(assertFetchable('http://example.com./', { allowPrivate: false, lookupFn: privateLookup })),
    ).resolves.toBe('BLOCKED_ADDRESS');
  });

  it('rejects a single-label hostname in strict mode', async () => {
    const lookupFn = async () => ['93.184.216.34'];
    await expect(
      codeOf(assertFetchable('http://intranet/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('INVALID_URL');
  });

  it('rejects a URL longer than 8192 characters', async () => {
    const raw = `http://example.com/${'a'.repeat(8200)}`;
    await expect(codeOf(assertFetchable(raw, { allowPrivate: false }))).resolves.toBe('INVALID_URL');
  });

  it('blocks the benchmarking range by default and allows it with the opt-in', async () => {
    const lookupFn = async () => ['198.18.0.53'];
    await expect(
      codeOf(assertFetchable('http://fakeip.example/', { allowPrivate: false, lookupFn })),
    ).resolves.toBe('BLOCKED_ADDRESS');
    const url = await assertFetchable('http://fakeip.example/', {
      allowPrivate: false,
      allowBenchmarkRange: true,
      lookupFn,
    });
    expect(url.hostname).toBe('fakeip.example');
  });

  it('never puts the resolved address in a blocked error message', async () => {
    const lookupFn = async () => ['::1'];
    const error = await assertFetchable('http://localhost.example/', {
      allowPrivate: false,
      lookupFn,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).code).toBe('BLOCKED_ADDRESS');
    expect((error as ScrapeError).message).not.toContain('::1');
  });

  it('blocks encoded IPv4 forms through canonicalisation', async () => {
    for (const raw of ['http://0x7f.1/', 'http://0177.0.0.1/', 'http://2130706433/', 'http://0/']) {
      await expect(codeOf(assertFetchable(raw, { allowPrivate: false }))).resolves.toBe(
        'BLOCKED_ADDRESS',
      );
    }
  });
});
