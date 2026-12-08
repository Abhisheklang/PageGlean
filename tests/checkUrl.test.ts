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
});
