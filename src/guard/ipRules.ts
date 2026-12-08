import { isIP } from 'node:net';

// Address policy for outbound fetches. An address is fetchable only when
// it is a globally reachable public address. Everything in the IANA
// special purpose registries that is not globally reachable is blocked:
// private, loopback, link-local, shared (carrier-grade NAT), documentation,
// benchmarking, discard-only, translation and other reserved ranges, in
// both their plain forms and the translated forms that embed an IPv4
// address inside an IPv6 one.
//
// One range needs an explicit opt-in rather than a silent exception:
// 198.18.0.0/15 (benchmarking). It is blocked by default, like every other
// special range. Some development networks answer public DNS names with
// placeholder addresses from this range (a "fake IP" proxy setup), and on
// such a network every public site would be refused. An operator on one of
// those networks can set PAGEGLEAN_ALLOW_BENCHMARKING=1 to allow the range;
// the setting is off unless it is deliberately turned on, and it is never
// set by a request.

export interface AddressPolicy {
  allowBenchmarkRange?: boolean;
}

const BLOCKED_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 "this host"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 shared address space (CGNAT)
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local, includes cloud metadata
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 documentation (TEST-NET-1)
  [0xc0586300, 24], // 192.88.99.0/24 6a44 relay (deprecated)
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6336400, 24], // 198.51.100.0/24 documentation (TEST-NET-2)
  [0xcb007100, 24], // 203.0.113.0/24 documentation (TEST-NET-3)
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved, includes 255.255.255.255
];

const BENCHMARK_IPV4: readonly [number, number] = [0xc6120000, 15]; // 198.18.0.0/15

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

export function isBlockedIpv4(ip: string, policy: AddressPolicy = {}): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  if (!policy.allowBenchmarkRange && ipv4InRange(ipInt, BENCHMARK_IPV4[0], BENCHMARK_IPV4[1])) {
    return true;
  }
  return BLOCKED_IPV4.some(([base, bits]) => ipv4InRange(ipInt, base, bits));
}

// Parses an IPv6 address into its eight 16-bit groups, expanding the "::"
// compression and a trailing embedded IPv4 address. Returns null when the
// text is not a well formed IPv6 address.
function parseIpv6(ip: string): number[] | null {
  let rest = ip.toLowerCase();

  let embeddedV4: number | null = null;
  if (rest.includes('.')) {
    const lastColon = rest.lastIndexOf(':');
    if (lastColon < 0) return null;
    embeddedV4 = ipv4ToInt(rest.slice(lastColon + 1));
    if (embeddedV4 === null) return null;
    rest = rest.slice(0, lastColon);
  }

  const halves = rest.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (text: string): number[] | null => {
    if (text === '') return [];
    const groups: number[] = [];
    for (const part of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };

  const head = parseGroups(halves[0] ?? '');
  if (head === null) return null;
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (tail === null) return null;

  const v4Groups = embeddedV4 === null ? 0 : 2;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - v4Groups - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    if (head.length + v4Groups !== 8) return null;
    groups = head;
  }
  if (embeddedV4 !== null) {
    groups.push((embeddedV4 >>> 16) & 0xffff, embeddedV4 & 0xffff);
  }
  return groups.length === 8 ? groups : null;
}

function embeddedIpv4Blocked(groups: number[], policy: AddressPolicy): boolean {
  const v4 = ((groups[6] ?? 0) << 16) | (groups[7] ?? 0);
  const text = [(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff].join('.');
  return isBlockedIpv4(text, policy);
}

export function isBlockedIpv6(ip: string, policy: AddressPolicy = {}): boolean {
  const groups = parseIpv6(ip);
  if (groups === null) return true;
  const [g0, g1, g2, g3, g4, g5] = groups as [number, number, number, number, number, number];

  // Translated and compatible forms are judged by the IPv4 address they
  // actually reach, never by their outer text form.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return embeddedIpv4Blocked(groups, policy); // IPv4-mapped ::ffff:0:0/96
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return embeddedIpv4Blocked(groups, policy); // IPv4-compatible ::/96, covers :: and ::1
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return embeddedIpv4Blocked(groups, policy); // NAT64 well-known prefix 64:ff9b::/96
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true; // NAT64 local-use prefix 64:ff9b:1::/48 is never a destination
  }
  if (g0 === 0x2002) {
    // 6to4 2002::/16 embeds its IPv4 address in the second and third groups.
    const v4 = ((g1 << 16) | g2) >>> 0;
    const text = [(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff].join('.');
    return isBlockedIpv4(text, policy);
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    // Teredo 2001::/32 stores the IPv4 address inverted in the last groups.
    const v4 = ((((groups[6] ?? 0) ^ 0xffff) << 16) | ((groups[7] ?? 0) ^ 0xffff)) >>> 0;
    const text = [(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff].join('.');
    return isBlockedIpv4(text, policy);
  }

  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard-only
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true; // 3fff::/20 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast

  // What is left must sit in the global unicast range 2000::/3. Anything
  // outside it is unallocated or reserved for another purpose, so it is
  // refused rather than given the benefit of the doubt.
  if ((g0 & 0xe000) !== 0x2000) return true;

  return false;
}

// True when the address is private, loopback, link-local, reserved or
// otherwise not a public web address. Anything that does not parse as an
// IP address at all is treated as blocked.
export function isBlockedAddress(address: string, policy: AddressPolicy = {}): boolean {
  const kind = isIP(address);
  if (kind === 4) return isBlockedIpv4(address, policy);
  if (kind === 6) return isBlockedIpv6(address, policy);
  return true;
}
