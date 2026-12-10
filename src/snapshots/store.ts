import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

// One stored scrape: the raw HTML as fetched (or as rendered), the
// cleaned markdown, and a small metadata record. Files live side by side
// in one directory, named by snapshot ID: <id>.html, <id>.md and
// <id>.json. The metadata carries the URL, fetch time, HTTP status,
// engine and quality score, plus a SHA-256 hash of the HTML, so later
// features (re-extraction, change monitoring) can find and compare old
// scrapes without fetching anything again.
//
// The store has a size cap. When writing a new snapshot would pass the
// cap, the snapshot is skipped and save() returns null; the scrape itself
// still succeeds. Nothing is deleted automatically: an operator clears
// the archive by deleting files from the directory.

export interface SnapshotMeta {
  id: string;
  url: string;
  requestedUrl: string;
  fetchedAt: string;
  status: number;
  engine: string;
  qualityScore: number;
  contentHash: string;
  htmlBytes: number;
  markdownBytes: number;
  // Set after the fact by a crawl that auto-tagged this page: the
  // tags computed from the stored markdown, written by setTags.
  tags?: string[];
  // The API key whose scrape stored this snapshot, when one did.
  // Read by the routes to keep one key holder from reading another
  // key's archive; never served in an API response.
  ownerKeyId?: string | null;
}

export interface SnapshotInput {
  url: string;
  requestedUrl: string;
  status: number;
  engine: string;
  qualityScore: number;
  html: string;
  markdown: string;
  ownerKeyId?: string | null;
}

export interface StoredSnapshot {
  meta: SnapshotMeta;
  markdown: string;
  html: string;
}

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class SnapshotStore {
  private ready: Promise<void> | null = null;
  private totalBytes = 0;

  constructor(
    private readonly dir: string,
    private readonly maxBytes: number,
  ) {}

  get directory(): string {
    return this.dir;
  }

  get bytesUsed(): number {
    return this.totalBytes;
  }

  get bytesCap(): number {
    return this.maxBytes;
  }

  private init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        await mkdir(this.dir, { recursive: true });
        this.totalBytes = 0;
        for (const meta of await this.readAllMeta()) {
          this.totalBytes += meta.htmlBytes + meta.markdownBytes;
        }
      })();
    }
    return this.ready;
  }

  private async readAllMeta(): Promise<SnapshotMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const metas: SnapshotMeta[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await readFile(path.join(this.dir, name), 'utf8');
        const meta = JSON.parse(raw) as SnapshotMeta;
        if (typeof meta.id === 'string' && ID_PATTERN.test(meta.id)) metas.push(meta);
      } catch {
        // A damaged metadata file is skipped, not fatal: the archive is
        // an operator-managed directory and one bad file must not take
        // the whole list down with it.
      }
    }
    metas.sort((a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1));
    return metas;
  }

  // Stores one scrape and returns its metadata, or null when the size
  // cap leaves no room. Callers treat null as "not archived", never as a
  // failed scrape.
  async save(input: SnapshotInput): Promise<SnapshotMeta | null> {
    await this.init();
    const htmlBytes = Buffer.byteLength(input.html, 'utf8');
    const markdownBytes = Buffer.byteLength(input.markdown, 'utf8');
    if (this.totalBytes + htmlBytes + markdownBytes > this.maxBytes) {
      return null;
    }
    // The space is reserved before the first awaited write, in the
    // same synchronous step as the cap check. Reserving after the
    // writes let concurrent saves each pass the check against the
    // same unspent total and together write far past the cap.
    this.totalBytes += htmlBytes + markdownBytes;
    const meta: SnapshotMeta = {
      id: randomUUID(),
      url: input.url,
      requestedUrl: input.requestedUrl,
      fetchedAt: new Date().toISOString(),
      status: input.status,
      engine: input.engine,
      qualityScore: input.qualityScore,
      contentHash: createHash('sha256').update(input.html, 'utf8').digest('hex'),
      htmlBytes,
      markdownBytes,
      ownerKeyId: input.ownerKeyId ?? null,
    };
    try {
      await writeFile(path.join(this.dir, `${meta.id}.html`), input.html, 'utf8');
      await writeFile(path.join(this.dir, `${meta.id}.md`), input.markdown, 'utf8');
      await writeFile(path.join(this.dir, `${meta.id}.json`), JSON.stringify(meta, null, 2), 'utf8');
    } catch (error) {
      this.totalBytes -= htmlBytes + markdownBytes;
      throw error;
    }
    return meta;
  }

  async list(limit = 100): Promise<SnapshotMeta[]> {
    await this.init();
    const metas = await this.readAllMeta();
    return metas.slice(0, Math.max(1, limit));
  }

  // Reads one snapshot back. The ID is checked against the exact shape
  // save() issues before it is used in a file path, so a caller-supplied
  // ID can never walk out of the archive directory.
  async get(id: string): Promise<StoredSnapshot | null> {
    await this.init();
    if (!ID_PATTERN.test(id)) return null;
    try {
      const metaRaw = await readFile(path.join(this.dir, `${id}.json`), 'utf8');
      const meta = JSON.parse(metaRaw) as SnapshotMeta;
      const markdown = await readFile(path.join(this.dir, `${id}.md`), 'utf8');
      const html = await readFile(path.join(this.dir, `${id}.html`), 'utf8');
      return { meta, markdown, html };
    } catch {
      return null;
    }
  }

  // Writes tags onto a stored snapshot's metadata, after the fact:
  // the tags are computed from the scrape's result, which only exists
  // once the scrape (and its snapshot) has finished. Returns false
  // when no snapshot with that ID is stored.
  async setTags(id: string, tags: string[]): Promise<boolean> {
    await this.init();
    if (!ID_PATTERN.test(id)) return false;
    try {
      const raw = await readFile(path.join(this.dir, `${id}.json`), 'utf8');
      const meta = JSON.parse(raw) as SnapshotMeta;
      meta.tags = tags;
      await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta, null, 2), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  async diskSize(): Promise<number> {
    try {
      const info = await stat(this.dir);
      return info.isDirectory() ? this.totalBytes : 0;
    } catch {
      return 0;
    }
  }
}
