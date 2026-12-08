import { isIP } from 'node:net';

// IPv4 ranges PageGlean will not fetch: "this host" addresses, loopback,
// private networks, carrier-grade NAT, link-local, protocol assignment and
// documentation ranges, multicast, and the reserved block at the top of the
// space. The benchmarking range 198.18.0.0/15 is deliberately not blocked:
// it is assigned to no host on any network, and some proxy setups answer
// DNS queries with placeholder addresses from this range, so blocking it
// would break ordinary public sites behind those proxies while protecting
// nothing.
const BLOCKED_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10
  [0x7f000000, 8], // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0000000, 24], // 192.0.0.0/24
  [0xc0000200, 24], // 192.0.2.0/24
  [0xc0586300, 24], // 192.88.99.0/24
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xc6336400, 24], // 198.51.100.0/24
  [0xcb007100, 24], // 203.0.113.0/24
  [0xe0000000, 4], // 224.0.0.0/4
  [0xf0000000, 4], // 240.0.0.0/4
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function ipv4InRange(ipInt: number, base: number, prefixBits: number): boolean {
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

export function isBlockedIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return BLOCKED_IPV4.some(([base, bits]) => ipv4InRange(ipInt, base, bits));
}

function ipv4FromMappedHex(tail: string): string | null {
  // tail looks like "c000:0201" in the address ::ffff:c000:0201
  const groups = tail.split(':');
  if (groups.length !== 2) return null;
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    const n = parseInt(group, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  return bytes.join('.');
}

export function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();

  // IPv4-mapped IPv6 addresses are judged by the IPv4 address inside them.
  if (lower.startsWith('::ffff:')) {
    const rest = lower.slice('::ffff:'.length);
    const v4 = rest.includes('.') ? rest : ipv4FromMappedHex(rest);
    if (v4 === null) return true;
    return isBlockedIpv4(v4);
  }

  if (lower === '::' || lower === '::1') return true; // unspecified, loopback

  const firstGroup = lower.split(':')[0] ?? '';
  const first = parseInt(firstGroup || '0', 16);
  if (Number.isNaN(first)) return true;

  if (first >= 0xfe80 && first <= 0xfebf) return true; // fe80::/10 link-local
  if (first >= 0xfc00 && first <= 0xfdff) return true; // fc00::/7 unique local
  if (first >= 0xff00) return true; // ff00::/8 multicast
  if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return true; // documentation
  if (lower.startsWith('64:ff9b:1:')) return true; // local-use translation prefix

  return false;
}

// True when the address is private, loopback, link-local, reserved or
// otherwise not a public web address. Anything that does not parse as an
// IP address at all is treated as blocked.
export function isBlockedAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isBlockedIpv4(address);
  if (kind === 6) return isBlockedIpv6(address);
  return true;
}
