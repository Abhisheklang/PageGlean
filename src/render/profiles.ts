import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';

// Persistent browser profiles: a named bundle of browser state
// (cookies and local storage, in Playwright's storage-state shape)
// that a capture can start from and write back to, so a logged-in
// session survives between calls. The state itself is a credential,
// so it is encrypted at rest with AES-256-GCM and the file holding
// it is owner-only. The key comes from PAGEGLEAN_PROFILE_ENCRYPTION_KEY
// when the operator sets one; otherwise a key file is generated
// beside the profiles, also owner-only. That protects the state
// against the profiles file being copied on its own; it does not
// protect against someone who can read the whole data directory,
// and the profile summary says which mode is in use so the operator
// is never guessing.
//
// Profiles are scoped to the API key that created them, like jobs
// and snapshots. Each use appends to the profile's privacy log: when
// it was used, on which host, with which engine, and how many
// requests the browser made and the guard blocked. Hosts and counts
// only, never full addresses or page content, so the log itself does
// not become a browsing history.
//
// What a profile does not carry: IndexedDB, service workers and
// cache storage are not part of storage state and are not persisted.

export type BrowserEngineName = 'chromium' | 'firefox' | 'webkit';

export interface ProfilePrivacyEntry {
  at: string;
  host: string;
  engine: BrowserEngineName;
  requests: number;
  blockedRequests: number;
  downloads: number;
}

export interface BrowserProfile {
  id: string;
  name: string;
  engine: BrowserEngineName;
  ownerKeyId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  // True once a capture has written browser state into the profile.
  hasState: boolean;
  privacyLog: ProfilePrivacyEntry[];
}

export interface BrowserProfileSummary extends Omit<BrowserProfile, 'privacyLog'> {
  privacyLogEntries: number;
  encryption: 'operator-key' | 'generated-key-file';
}

interface StoredProfile extends BrowserProfile {
  // The encrypted storage state, base64: iv, auth tag and ciphertext
  // joined with dots. Absent until a capture writes state.
  stateCipher?: string;
}

interface ProfilesFile {
  version: 1;
  profiles: StoredProfile[];
}

const MAX_PROFILES_PER_OWNER = 50;
const MAX_PRIVACY_ENTRIES = 100;
const KEY_FILE_NAME = '.profile-key';
const PROFILES_FILE_NAME = 'browser-profiles.json';

export function summarizeProfile(
  profile: BrowserProfile,
  encryption: BrowserProfileSummary['encryption'],
): BrowserProfileSummary {
  const { privacyLog, ...rest } = profile;
  return { ...rest, privacyLogEntries: privacyLog.length, encryption };
}

export class BrowserProfileStore {
  private readonly file: string;
  private readonly keyFile: string;
  private writeChain: Promise<void> = Promise.resolve();
  private keyPromise: Promise<Buffer> | null = null;

  constructor(private readonly config: AppConfig) {
    const dir = path.resolve(config.dataDir);
    this.file = path.join(dir, PROFILES_FILE_NAME);
    this.keyFile = path.join(dir, KEY_FILE_NAME);
  }

  get encryptionMode(): BrowserProfileSummary['encryption'] {
    return this.config.profileEncryptionKey ? 'operator-key' : 'generated-key-file';
  }

  private async key(): Promise<Buffer> {
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        if (this.config.profileEncryptionKey) {
          // The passphrase is stretched with a fixed application salt.
          // The salt is not a secret; its job is to make the derived
          // key specific to this use.
          return scryptSync(this.config.profileEncryptionKey, 'pageglean-browser-profiles-v1', 32);
        }
        await mkdir(path.dirname(this.keyFile), { recursive: true });
        try {
          const existing = (await readFile(this.keyFile, 'utf8')).trim();
          const key = Buffer.from(existing, 'base64');
          if (key.length === 32) return key;
        } catch {
          // No key file yet; generate one below.
        }
        const key = randomBytes(32);
        const temporary = `${this.keyFile}.tmp-${process.pid}`;
        await writeFile(temporary, `${key.toString('base64')}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
        await rename(temporary, this.keyFile);
        return key;
      })();
    }
    return this.keyPromise;
  }

  private async encryptState(state: unknown): Promise<string> {
    const key = await this.key();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(state), 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [iv, tag, ciphertext].map((part) => part.toString('base64')).join('.');
  }

  private async decryptState(cipherText: string): Promise<unknown> {
    const parts = cipherText.split('.');
    if (parts.length !== 3) {
      throw new ScrapeError(
        'PROFILE_STATE_UNREADABLE',
        'The stored browser profile state is not in the expected shape. Delete the profile and create it again.',
        500,
      );
    }
    const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64')) as [
      Buffer,
      Buffer,
      Buffer,
    ];
    try {
      const decipher = createDecipheriv('aes-256-gcm', await this.key(), iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(plain.toString('utf8')) as unknown;
    } catch {
      throw new ScrapeError(
        'PROFILE_STATE_UNREADABLE',
        'The stored browser profile state could not be decrypted. The encryption key may have changed since the profile was written. Delete the profile and create it again.',
        500,
      );
    }
  }

  private async readAll(): Promise<StoredProfile[]> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as ProfilesFile;
      return Array.isArray(parsed.profiles) ? parsed.profiles : [];
    } catch {
      return [];
    }
  }

  private async update<T>(mutate: (profiles: StoredProfile[]) => T): Promise<T> {
    let result: T;
    const run = async (): Promise<void> => {
      const profiles = await this.readAll();
      result = mutate(profiles);
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp-${process.pid}-${randomUUID()}`;
      await writeFile(
        temporary,
        `${JSON.stringify({ version: 1, profiles } satisfies ProfilesFile, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      await rename(temporary, this.file);
    };
    this.writeChain = this.writeChain.then(run, run);
    await this.writeChain;
    return result!;
  }

  async list(ownerKeyId: string | null): Promise<BrowserProfile[]> {
    const profiles = await this.readAll();
    return profiles
      .filter((profile) => profile.ownerKeyId === ownerKeyId)
      .map(({ stateCipher: _stateCipher, ...profile }) => profile);
  }

  async create(
    name: string,
    engine: BrowserEngineName,
    ownerKeyId: string | null,
  ): Promise<BrowserProfile> {
    return this.update((profiles) => {
      const own = profiles.filter((profile) => profile.ownerKeyId === ownerKeyId);
      if (own.some((profile) => profile.name === name)) {
        throw new ScrapeError(
          'PROFILE_EXISTS',
          `A browser profile named "${name}" already exists. Choose another name, or delete the existing profile first.`,
          409,
        );
      }
      if (own.length >= MAX_PROFILES_PER_OWNER) {
        throw new ScrapeError(
          'TOO_MANY_PROFILES',
          `At most ${MAX_PROFILES_PER_OWNER} browser profiles are kept per caller. Delete one before creating another.`,
          429,
        );
      }
      const profile: StoredProfile = {
        id: randomUUID(),
        name,
        engine,
        ownerKeyId,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        hasState: false,
        privacyLog: [],
      };
      profiles.push(profile);
      const { stateCipher: _stateCipher, ...publicProfile } = profile;
      return publicProfile;
    });
  }

  async get(id: string, ownerKeyId: string | null): Promise<BrowserProfile | null> {
    const profiles = await this.readAll();
    const found = profiles.find(
      (profile) => profile.id === id && profile.ownerKeyId === ownerKeyId,
    );
    if (!found) return null;
    const { stateCipher: _stateCipher, ...profile } = found;
    return profile;
  }

  async delete(id: string, ownerKeyId: string | null): Promise<boolean> {
    return this.update((profiles) => {
      const index = profiles.findIndex(
        (profile) => profile.id === id && profile.ownerKeyId === ownerKeyId,
      );
      if (index < 0) return false;
      profiles.splice(index, 1);
      return true;
    });
  }

  // The decrypted storage state for a capture, or null when the
  // profile has none yet. The state is a credential: callers pass it
  // to the renderer and never serve it back.
  async readState(id: string, ownerKeyId: string | null): Promise<unknown | null> {
    const profiles = await this.readAll();
    const found = profiles.find(
      (profile) => profile.id === id && profile.ownerKeyId === ownerKeyId,
    );
    if (!found) return null;
    if (!found.stateCipher) return null;
    return this.decryptState(found.stateCipher);
  }

  // Writes the browser state a capture ended with back into the
  // profile, encrypted, and records the use in the privacy log.
  async recordUse(
    id: string,
    ownerKeyId: string | null,
    state: unknown,
    entry: ProfilePrivacyEntry,
  ): Promise<void> {
    const cipher = state === null || state === undefined ? null : await this.encryptState(state);
    await this.update((profiles) => {
      const found = profiles.find(
        (profile) => profile.id === id && profile.ownerKeyId === ownerKeyId,
      );
      if (!found) return;
      if (cipher) {
        found.stateCipher = cipher;
        found.hasState = true;
      }
      found.lastUsedAt = entry.at;
      found.privacyLog = [...found.privacyLog, entry].slice(-MAX_PRIVACY_ENTRIES);
    });
  }
}
