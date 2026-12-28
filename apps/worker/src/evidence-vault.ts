import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const FORMAT_VERSION = 1;
const FILE_SUFFIX = ".evidence";
const WRITE_SUFFIX = ".tmp";
const STAT_CONCURRENCY = 64;

const HANDLE = /^[0-9a-f-]{36}$/u;

async function unlessMissing<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export interface EvidenceRecord {
  readonly handle: string;
  readonly digest: string;
  readonly redactedExcerpt: string;
}

export interface EvidenceFile {
  readonly handle: string;
  readonly bytes: number;
  readonly modifiedAt: Date;
}

interface StoreEvidenceInput {
  readonly evidence: string;
  readonly redactedExcerpt: string;
}

interface EncryptedEvidenceVaultInput {
  readonly directory: string;
  readonly key: Uint8Array;
}

export class EncryptedEvidenceVault {
  readonly #directory: string;
  readonly #key: Buffer;

  constructor(input: EncryptedEvidenceVaultInput) {
    if (input.key.byteLength !== KEY_BYTES) {
      throw new Error(`Evidence key must contain ${KEY_BYTES} bytes.`);
    }
    this.#directory = input.directory;
    this.#key = Buffer.from(input.key);
  }

  async store(input: StoreEvidenceInput): Promise<EvidenceRecord> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const handle = randomUUID();
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(handle, "utf8"));
    const ciphertext = Buffer.concat([
      cipher.update(input.evidence, "utf8"),
      cipher.final(),
    ]);
    const payload = Buffer.concat([
      Buffer.from([FORMAT_VERSION]),
      nonce,
      cipher.getAuthTag(),
      ciphertext,
    ]);
    const destination = this.#path(handle);
    const temporary = `${destination}.${randomUUID()}${WRITE_SUFFIX}`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(payload);
        // The journal commits a reference to this file, so its content has to be on disk first.
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
    } catch (error: unknown) {
      await rm(temporary, { force: true });
      throw error;
    }

    return {
      handle,
      digest: createHash("sha256").update(input.evidence).digest("hex"),
      redactedExcerpt: input.redactedExcerpt,
    };
  }

  async read(handle: string): Promise<string> {
    const payload = await readFile(this.#path(handle));
    const version = payload.at(0);
    if (version !== FORMAT_VERSION) throw new Error("Unsupported evidence format.");
    const nonce = payload.subarray(1, 1 + NONCE_BYTES);
    const tag = payload.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
    const ciphertext = payload.subarray(1 + NONCE_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(handle, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  async files(): Promise<readonly EvidenceFile[]> {
    const stored = await this.#entries((name) => HANDLE.test(name.replace(FILE_SUFFIX, "")));
    return stored.map(({ name, bytes, modifiedAt }) => ({
      handle: name.replace(FILE_SUFFIX, ""),
      bytes,
      modifiedAt,
    }));
  }

  async remove(handle: string): Promise<void> {
    await rm(this.#path(handle), { force: true });
  }

  /** Removes what a crash left behind in the middle of a write. */
  async removeAbandonedWrites(before: Date): Promise<void> {
    for (const { name, modifiedAt } of await this.#entries((name) => name.endsWith(WRITE_SUFFIX))) {
      if (modifiedAt < before) await rm(join(this.#directory, name), { force: true });
    }
  }

  async #entries(
    matches: (name: string) => boolean,
  ): Promise<readonly { name: string; bytes: number; modifiedAt: Date }[]> {
    const names = (await unlessMissing(readdir(this.#directory)))?.filter(matches) ?? [];
    const entries: { name: string; bytes: number; modifiedAt: Date }[] = [];
    for (let start = 0; start < names.length; start += STAT_CONCURRENCY) {
      const batch = names.slice(start, start + STAT_CONCURRENCY).map(async (name) => {
        const stats = await unlessMissing(stat(join(this.#directory, name)));
        return stats === undefined ? [] : [{ name, bytes: stats.size, modifiedAt: stats.mtime }];
      });
      entries.push(...(await Promise.all(batch)).flat());
    }
    return entries;
  }

  #path(handle: string): string {
    if (!HANDLE.test(handle)) throw new Error("Invalid evidence handle.");
    return join(this.#directory, `${handle}${FILE_SUFFIX}`);
  }
}

