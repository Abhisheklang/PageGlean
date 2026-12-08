import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

// PageGlean's own API keys. A key is one string: the prefix pg-, a
// public identifier, and a 256 bit secret, like
// pg-1a2b3c4d5e6f-<64 hex characters>. The identifier is how the
// server finds the key; the secret is what proves the caller holds
// it. The server stores only a salted scrypt hash of the secret, so
// the data directory never contains a usable key, and the full key is
// shown exactly once, at creation or rotation.
//
// Keys live in keys.json in the data directory; usage counts live in
// key-usage.json, one count per key per day, which is what the
// monthly quota and the usage endpoint are computed from.

export const KEY_SCOPES = [
  'scrape',
  'crawl',
  'map',
  'batch',
  'extract',
  'search',
  'parse',
  'admin-read',
] as const;

export type KeyScope = (typeof KEY_SCOPES)[number];

export interface KeyRecord {
  id: string;
  name: string;
  scopes: KeyScope[];
  salt: string;
  hash: string;
  // The last four characters of the secret, kept so the dashboard can
  // tell keys apart. Four characters of a 256 bit secret identify a
  // key without giving any of it away.
  suffix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revoked: boolean;
  rateLimitPerMinute: number;
  // 0 means no monthly quota.
  monthlyQuota: number;
}

export type KeyMetadata = Omit<KeyRecord, 'salt' | 'hash'>;

export function keyMetadata(record: KeyRecord): KeyMetadata {
  const { salt: _salt, hash: _hash, ...metadata } = record;
  return metadata;
}

const KEY_PATTERN = /^pg-([0-9a-f]{12})-([0-9a-f]{64})$/;

export function parsePresentedKey(presented: string): { id: string; secret: string } | null {
  const match = KEY_PATTERN.exec(presented.trim());
  if (!match) return null;
  return { id: match[1] as string, secret: match[2] as string };
}

interface KeysFile {
  keys: KeyRecord[];
}

interface UsageFile {
  // keyId -> 'YYYY-MM-DD' -> request count
  days: Record<string, Record<string, number>>;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function monthPrefix(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export interface CreateKeyInput {
  name: string;
  scopes: KeyScope[];
  rateLimitPerMinute: number;
  monthlyQuota: number;
  expiresAt: string | null;
}

export type VerifyFailure = 'malformed' | 'unknown' | 'mismatch' | 'revoked' | 'expired';

export class ApiKeyStore {
  private readonly keysFile: string;
  private readonly usageFile: string;
  private readonly keys = new Map<string, KeyRecord>();
  private readonly usage = new Map<string, Map<string, number>>();
  private readonly minuteHits = new Map<string, number[]>();
  private writeChain: Promise<void> = Promise.resolve();
  private usagePersistTimer: NodeJS.Timeout | null = null;
  readonly ready: Promise<void>;

  constructor(dataDir: string) {
    this.keysFile = path.join(dataDir, 'keys.json');
    this.usageFile = path.join(dataDir, 'key-usage.json');
    this.ready = this.load();
  }

  private async load(): Promise<void> {
    const storedKeys = await readJson<KeysFile>(this.keysFile, { keys: [] });
    for (const record of storedKeys.keys) this.keys.set(record.id, record);
    const storedUsage = await readJson<UsageFile>(this.usageFile, { days: {} });
    for (const [keyId, days] of Object.entries(storedUsage.days)) {
      this.usage.set(keyId, new Map(Object.entries(days)));
    }
  }

  private persistKeys(): Promise<void> {
    const snapshot: KeysFile = { keys: [...this.keys.values()] };
    const run = async (): Promise<void> => {
      await writeJson(this.keysFile, snapshot);
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  // Usage changes on every request, so its writes are debounced: the
  // counts are exact in memory at all times, and the file catches up
  // within a second. A crash can lose the last second of counts,
  // which is metering detail, never key material.
  private scheduleUsagePersist(): void {
    if (this.usagePersistTimer) return;
    this.usagePersistTimer = setTimeout(() => {
      this.usagePersistTimer = null;
      const days: Record<string, Record<string, number>> = {};
      for (const [keyId, byDay] of this.usage) days[keyId] = Object.fromEntries(byDay);
      const snapshot: UsageFile = { days };
      const run = async (): Promise<void> => {
        await writeJson(this.usageFile, snapshot);
        await writeJson(this.keysFile, { keys: [...this.keys.values()] } satisfies KeysFile);
      };
      this.writeChain = this.writeChain.then(run, run);
      void this.writeChain.catch(() => undefined);
    }, 250);
    this.usagePersistTimer.unref();
  }

  private async newSecret(record: KeyRecord): Promise<string> {
    const secret = randomBytes(32).toString('hex');
    record.salt = randomBytes(16).toString('hex');
    record.hash = (await scryptAsync(secret, Buffer.from(record.salt, 'hex'), 32)).toString('hex');
    record.suffix = secret.slice(-4);
    return `pg-${record.id}-${secret}`;
  }

  async create(input: CreateKeyInput): Promise<{ record: KeyRecord; fullKey: string }> {
    await this.ready;
    const record: KeyRecord = {
      id: randomBytes(6).toString('hex'),
      name: input.name,
      scopes: [...input.scopes],
      salt: '',
      hash: '',
      suffix: '',
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt: input.expiresAt,
      revoked: false,
      rateLimitPerMinute: input.rateLimitPerMinute,
      monthlyQuota: input.monthlyQuota,
    };
    const fullKey = await this.newSecret(record);
    this.keys.set(record.id, record);
    await this.persistKeys();
    return { record, fullKey };
  }

  async verify(
    presented: string,
  ): Promise<{ record: KeyRecord } | { failure: VerifyFailure }> {
    await this.ready;
    const parsed = parsePresentedKey(presented);
    if (!parsed) return { failure: 'malformed' };
    const record = this.keys.get(parsed.id);
    if (!record) return { failure: 'unknown' };
    if (record.revoked) return { failure: 'revoked' };
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      return { failure: 'expired' };
    }
    const candidate = await scryptAsync(
      parsed.secret,
      Buffer.from(record.salt, 'hex'),
      32,
    );
    const stored = Buffer.from(record.hash, 'hex');
    if (candidate.length !== stored.length || !timingSafeEqual(candidate, stored)) {
      return { failure: 'mismatch' };
    }
    return { record };
  }

  async revoke(id: string): Promise<KeyRecord | null> {
    await this.ready;
    const record = this.keys.get(id);
    if (!record) return null;
    record.revoked = true;
    await this.persistKeys();
    return record;
  }

  // Rotation keeps the key's identifier, name, scopes and limits, and
  // replaces the secret. The old full key stops working the moment
  // the new hash is stored; there is no overlap window to guess in.
  async rotate(id: string): Promise<{ record: KeyRecord; fullKey: string } | null> {
    await this.ready;
    const record = this.keys.get(id);
    if (!record) return null;
    const fullKey = await this.newSecret(record);
    record.revoked = false;
    record.lastUsedAt = null;
    await this.persistKeys();
    return { record, fullKey };
  }

  async get(id: string): Promise<KeyRecord | null> {
    await this.ready;
    return this.keys.get(id) ?? null;
  }

  async list(): Promise<KeyRecord[]> {
    await this.ready;
    return [...this.keys.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // The per-key per-minute limit. A request that is allowed is also
  // counted, so the check and the count cannot disagree.
  checkMinute(record: KeyRecord, now: number = Date.now()): {
    allowed: boolean;
    retryAfterSeconds: number;
  } {
    const kept = (this.minuteHits.get(record.id) ?? []).filter((at) => now - at < 60_000);
    if (kept.length >= record.rateLimitPerMinute) {
      this.minuteHits.set(record.id, kept);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(((kept[0] as number) + 60_000 - now) / 1000)),
      };
    }
    kept.push(now);
    this.minuteHits.set(record.id, kept);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  monthUsage(keyId: string, now: Date = new Date()): number {
    const byDay = this.usage.get(keyId);
    if (!byDay) return 0;
    const prefix = monthPrefix(now);
    let total = 0;
    for (const [day, count] of byDay) {
      if (day.startsWith(prefix)) total += count;
    }
    return total;
  }

  quotaExceeded(record: KeyRecord, now: Date = new Date()): boolean {
    return record.monthlyQuota > 0 && this.monthUsage(record.id, now) >= record.monthlyQuota;
  }

  // Seconds until the first day of next month, for Retry-After on a
  // quota refusal.
  quotaRetryAfterSeconds(now: Date = new Date()): number {
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
  }

  recordUse(record: KeyRecord, now: Date = new Date()): void {
    let byDay = this.usage.get(record.id);
    if (!byDay) {
      byDay = new Map();
      this.usage.set(record.id, byDay);
    }
    const day = dayKey(now);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    record.lastUsedAt = now.toISOString();
    this.scheduleUsagePersist();
  }

  usageFor(keyId: string): {
    days: Array<{ date: string; requests: number }>;
    month: { month: string; requests: number };
    total: number;
  } {
    const byDay = this.usage.get(keyId);
    const days = byDay
      ? [...byDay.entries()]
          .map(([date, requests]) => ({ date, requests }))
          .sort((a, b) => a.date.localeCompare(b.date))
      : [];
    const now = new Date();
    return {
      days,
      month: { month: monthPrefix(now), requests: this.monthUsage(keyId, now) },
      total: days.reduce((sum, entry) => sum + entry.requests, 0),
    };
  }
}
