import { describe, expect, it } from 'vitest';
import { isBlockedAddress } from '../src/guard/ipRules.js';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '127.53.1.9',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.255',
    '0.0.0.0',
    '192.0.2.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'febf::ffff',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:0001',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::7f00:1',
    '64:ff9b::ac10:5',
    '64:ff9b:1::1',
    '100::1',
    '100:0:0:0::1',
    '::7f00:1',
    '0:0:0:0:0:0:7f00:1',
    '2002:7f00:1::1',
    '2002:a9fe:a9fe::1',
    '2001:0:4136:e378:8000:63bf:f5ff:fffe',
    '3fff::1',
    '1::1',
    '::ffff:10.0.0.9',
    'not-an-ip',
    '',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.15.0.1',
    '172.32.0.1',
    '11.0.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    '64:ff9b::5db8:d822',
    '2002:808:808::1',
  ])('allows %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it('blocks the benchmarking range 198.18.0.0/15 by default', () => {
    expect(isBlockedAddress('198.18.0.53')).toBe(true);
    expect(isBlockedAddress('198.19.255.255')).toBe(true);
  });

  it('allows the benchmarking range only with the explicit opt-in', () => {
    expect(isBlockedAddress('198.18.0.53', { allowBenchmarkRange: true })).toBe(false);
    expect(isBlockedAddress('198.19.0.1', { allowBenchmarkRange: true })).toBe(false);
  });
});
