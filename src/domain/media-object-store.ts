/**
 * #506 (picks A + A + A, env-only credentials): an S3-compatible object
 * store as the durable tier behind the content-hash media cache.
 *
 * The local cache stays the hot tier and the default backend. When the
 * MEDIA_S3_* variables name a bucket, every cached object is also written
 * to the bucket under `<prefix><sha256>`; local copies can then be evicted
 * by the cache budget without losing the bytes, a cache miss restores from
 * the bucket before asking WhatsApp again, and the dashboard download
 * route can hand out a short-lived signed URL instead of streaming through
 * the app. Credentials come from the environment only and never reach the
 * database, logs or API responses.
 */

import { S3Client } from 'bun';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface MediaObjectStore {
  /** Backend label for status surfaces; never carries credentials. */
  readonly description: { kind: 's3'; bucket: string; endpoint?: string; prefix: string };
  put(sha256: string, localPath: string, contentType?: string): Promise<void>;
  has(sha256: string): Promise<boolean>;
  /** Raw bytes of an object; the caller verifies the hash. */
  read(sha256: string): Promise<Uint8Array>;
  remove(sha256: string): Promise<void>;
  signedUrl(sha256: string, options: { expiresInSeconds: number; contentType?: string }): string;
}

export interface MediaS3Config {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  region?: string;
  prefix: string;
  virtualHostedStyle: boolean;
}

export type MediaS3ConfigResult =
  | { status: 'off' }
  | { status: 'invalid'; reason: string }
  | { status: 'on'; config: MediaS3Config };

/** Reads MEDIA_S3_*; absent bucket means local-only, a half-set config is refused. */
export function resolveMediaS3Config(env: Record<string, string | undefined> = process.env): MediaS3ConfigResult {
  const bucket = env.MEDIA_S3_BUCKET?.trim();
  if (!bucket) return { status: 'off' };
  const accessKeyId = env.MEDIA_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.MEDIA_S3_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    return { status: 'invalid', reason: 'MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY are required with MEDIA_S3_BUCKET' };
  }
  const endpoint = env.MEDIA_S3_ENDPOINT?.trim() || undefined;
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      return { status: 'invalid', reason: 'MEDIA_S3_ENDPOINT is not a URL' };
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { status: 'invalid', reason: 'MEDIA_S3_ENDPOINT must be http(s)' };
    if (url.username || url.password) return { status: 'invalid', reason: 'MEDIA_S3_ENDPOINT must not carry credentials' };
  }
  const rawPrefix = env.MEDIA_S3_PREFIX?.trim() ?? 'media/';
  if (!/^[A-Za-z0-9!_.*'()/-]{0,200}$/.test(rawPrefix) || rawPrefix.includes('..')) {
    return { status: 'invalid', reason: 'MEDIA_S3_PREFIX may hold only safe key characters' };
  }
  const prefix = rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix;
  return {
    status: 'on',
    config: {
      bucket, accessKeyId, secretAccessKey, endpoint,
      region: env.MEDIA_S3_REGION?.trim() || undefined,
      prefix,
      virtualHostedStyle: env.MEDIA_S3_VIRTUAL_HOSTED === '1',
    },
  };
}

function keyFor(prefix: string, sha256: string): string {
  if (!SHA256_HEX.test(sha256)) throw new Error('Invalid media object key');
  return `${prefix}${sha256}`;
}

export class S3MediaObjectStore implements MediaObjectStore {
  readonly description: MediaObjectStore['description'];
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(config: MediaS3Config) {
    this.prefix = config.prefix;
    this.description = {
      kind: 's3', bucket: config.bucket, prefix: config.prefix,
      ...(config.endpoint ? { endpoint: new URL(config.endpoint).origin } : {}),
    };
    this.client = new S3Client({
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.region ? { region: config.region } : {}),
      virtualHostedStyle: config.virtualHostedStyle,
    });
  }

  async put(sha256: string, localPath: string, contentType?: string): Promise<void> {
    await this.client.write(keyFor(this.prefix, sha256), Bun.file(localPath), contentType ? { type: contentType } : undefined);
  }

  async has(sha256: string): Promise<boolean> {
    return this.client.exists(keyFor(this.prefix, sha256));
  }

  async read(sha256: string): Promise<Uint8Array> {
    return new Uint8Array(await this.client.file(keyFor(this.prefix, sha256)).arrayBuffer());
  }

  async remove(sha256: string): Promise<void> {
    await this.client.unlink(keyFor(this.prefix, sha256));
  }

  signedUrl(sha256: string, options: { expiresInSeconds: number; contentType?: string }): string {
    return this.client.presign(keyFor(this.prefix, sha256), {
      expiresIn: options.expiresInSeconds,
      method: 'GET',
      ...(options.contentType ? { type: options.contentType } : {}),
    });
  }
}

let cached: { result: MediaS3ConfigResult; store?: MediaObjectStore } | undefined;

/** Process-wide store from the environment, or undefined when S3 is off or misconfigured. */
export function mediaObjectStoreFromEnv(): MediaObjectStore | undefined {
  if (!cached) {
    const result = resolveMediaS3Config();
    cached = { result, ...(result.status === 'on' ? { store: new S3MediaObjectStore(result.config) } : {}) };
  }
  return cached.store;
}

/** Status for doctor and the capability surface; credentials never appear. */
export function mediaObjectStoreStatus(): { backend: 'local' | 's3'; issue?: string; bucket?: string } {
  mediaObjectStoreFromEnv();
  const result = cached?.result ?? { status: 'off' };
  if (result.status === 'on') return { backend: 's3', bucket: result.config.bucket };
  if (result.status === 'invalid') return { backend: 'local', issue: result.reason };
  return { backend: 'local' };
}
