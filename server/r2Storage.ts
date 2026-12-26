import { createHash, createHmac } from 'node:crypto';
import { classifyStorageResponse, StorageUnavailableError } from './storageErrors.js';

export type R2Config = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  keyPrefix: string;
};

export type PresignedUpload = {
  uploadUrl: string;
  method: 'PUT';
  headers: { 'Content-Type': string };
  path: string;
  expiresAt: string;
};

export type R2ObjectData = {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  size: number;
  uploadedAt: Date;
  etag: string | null;
};

export type R2ObjectMeta = {
  size: number;
  contentType: string;
  lastModified: Date;
  etag: string | null;
};

export type R2ListedObject = {
  key: string;
  logicalPath: string;
  size: number;
  lastModified: Date;
  etag: string | null;
};

const AWS_REGION = 'auto';
const AWS_SERVICE = 's3';
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

function normalizeKeyPrefix(raw: string | undefined): string {
  const value = (raw === undefined ? 'aces-music/' : raw).trim();
  if (!value) return '';
  if (value.startsWith('/') || value.includes('..') || value.includes('\\')) {
    throw new Error('Invalid R2_KEY_PREFIX.');
  }
  return value.endsWith('/') ? value : `${value}/`;
}

export function getR2Config(): R2Config | null {
  const bucket = process.env.R2_BUCKET_NAME?.trim() || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const rawEndpoint = process.env.R2_ENDPOINT?.trim() || '';
  const accountId = process.env.R2_ACCOUNT_ID?.trim() || '';
  const endpoint = (rawEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    keyPrefix: normalizeKeyPrefix(process.env.R2_KEY_PREFIX),
  };
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

function assertSafeLogicalPath(logicalPath: string): string {
  if (!logicalPath || logicalPath.startsWith('/') || logicalPath.includes('..') || logicalPath.includes('\\') || /[\u0000-\u001f]/.test(logicalPath)) {
    throw new Error('Invalid audio storage path.');
  }
  return logicalPath;
}

export function r2ObjectKey(logicalPath: string, keyPrefix?: string): string {
  const safe = assertSafeLogicalPath(logicalPath);
  const prefix = keyPrefix !== undefined ? normalizeKeyPrefix(keyPrefix) : normalizeKeyPrefix(process.env.R2_KEY_PREFIX);
  return `${prefix}${safe}`;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Key(key: string): string {
  return key.split('/').map(encodeRfc3986).join('/');
}

function amzTimestamps(date: Date) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function hmacSha256(key: Buffer | string, message: string): Buffer {
  return createHmac('sha256', key).update(message, 'utf8').digest();
}

function signingKey(secretAccessKey: string, dateStamp: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, AWS_REGION);
  const kService = hmacSha256(kRegion, AWS_SERVICE);
  return hmacSha256(kService, 'aws4_request');
}

function sha256Hex(value: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function buildObjectUrl(config: R2Config, key: string): { url: URL; canonicalUri: string; host: string } {
  const endpointUrl = new URL(config.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const canonicalUri = `${basePath}/${encodeRfc3986(config.bucket)}/${encodeS3Key(key)}`;
  const url = new URL(`${endpointUrl.origin}${canonicalUri}`);
  return { url, canonicalUri, host: endpointUrl.host };
}

function buildBucketUrl(config: R2Config): { url: URL; canonicalUri: string; host: string } {
  const endpointUrl = new URL(config.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, '');
  const canonicalUri = `${basePath}/${encodeRfc3986(config.bucket)}`;
  const url = new URL(`${endpointUrl.origin}${canonicalUri}`);
  return { url, canonicalUri, host: endpointUrl.host };
}

function canonicalizeQuery(params: [string, string][]): string {
  return params
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function signHeaders(params: {
  config: R2Config;
  method: string;
  canonicalUri: string;
  queryString: string;
  headers: Record<string, string>;
  payloadHash: string;
  now?: Date;
}): Record<string, string> {
  const { amzDate, dateStamp } = amzTimestamps(params.now ?? new Date());
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(params.headers)) {
    normalized[key.toLowerCase()] = value.trim().replace(/\s+/g, ' ');
  }
  normalized['x-amz-date'] = amzDate;
  normalized['x-amz-content-sha256'] = params.payloadHash;

  const sortedNames = Object.keys(normalized).sort();
  const canonicalHeaders = sortedNames.map(name => `${name}:${normalized[name]}\n`).join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    params.method.toUpperCase(),
    params.canonicalUri,
    params.queryString,
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${AWS_REGION}/${AWS_SERVICE}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(params.config.secretAccessKey, dateStamp))
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    ...params.headers,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': params.payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function requireConfig(): R2Config {
  const config = getR2Config();
  if (!config) {
    throw new StorageUnavailableError(
      503,
      'STORAGE_UNAVAILABLE',
      60,
      'Private R2 audio storage is not configured.',
    );
  }
  return config;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? unescapeXml(match[1]) : null;
}

function toStorageError(status: number, bodyText: string, fallback: string): StorageUnavailableError {
  const classified = classifyStorageResponse(status, bodyText);
  return new StorageUnavailableError(
    classified.status,
    classified.code,
    classified.retryAfterSeconds,
    classified.code === 'STORAGE_RATE_LIMITED'
      ? 'Audio storage is temporarily rate-limited. Wait before retrying.'
      : fallback,
  );
}

export function presignR2PutObject(params: {
  logicalPath: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds?: number;
  now?: Date;
}): PresignedUpload {
  const config = requireConfig();
  const key = r2ObjectKey(params.logicalPath, config.keyPrefix);
  const expires = Math.min(1800, Math.max(60, Math.floor(params.expiresInSeconds ?? 900)));
  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = amzTimestamps(now);
  const { url, canonicalUri, host } = buildObjectUrl(config, key);

  const credentialScope = `${dateStamp}/${AWS_REGION}/${AWS_SERVICE}/aws4_request`;
  const signedHeaders = 'content-length;content-type;host';
  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Content-Sha256', 'UNSIGNED-PAYLOAD'],
    ['X-Amz-Credential', `${config.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  const canonicalQuery = canonicalizeQuery(queryParams);
  const canonicalHeaders =
    `content-length:${params.contentLength}\n` +
    `content-type:${params.contentType.trim()}\n` +
    `host:${host}\n`;

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(config.secretAccessKey, dateStamp))
    .update(stringToSign, 'utf8')
    .digest('hex');

  url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
  return {
    uploadUrl: url.toString(),
    method: 'PUT',
    headers: { 'Content-Type': params.contentType.trim() },
    path: params.logicalPath,
    expiresAt: new Date(now.getTime() + expires * 1000).toISOString(),
  };
}

export async function r2GetObject(logicalPath: string, signal?: AbortSignal): Promise<R2ObjectData | null> {
  const config = requireConfig();
  const key = r2ObjectKey(logicalPath, config.keyPrefix);
  const { url, canonicalUri, host } = buildObjectUrl(config, key);
  const headers = signHeaders({
    config,
    method: 'GET',
    canonicalUri,
    queryString: '',
    headers: { host },
    payloadHash: 'UNSIGNED-PAYLOAD',
  });
  let response: Response;
  try {
    response = await fetch(url, { method: 'GET', headers, signal });
  } catch {
    throw new StorageUnavailableError(503, 'STORAGE_UNAVAILABLE', 60, 'Could not connect to private audio storage.');
  }
  if (response.status === 404) return null;
  if (!response.ok || !response.body) {
    const bodyText = await response.text().catch(() => '');
    throw toStorageError(response.status, bodyText, 'Could not read audio from private storage.');
  }
  const lastModifiedHeader = response.headers.get('last-modified');
  const parsedDate = lastModifiedHeader ? new Date(lastModifiedHeader) : new Date(NaN);
  const size = Number(response.headers.get('content-length') ?? '0');
  return {
    body: response.body as ReadableStream<Uint8Array>,
    contentType: response.headers.get('content-type') || 'audio/mpeg',
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    uploadedAt: Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date(NaN),
    etag: response.headers.get('etag'),
  };
}

export async function r2PutObject(
  logicalPath: string,
  body: Buffer | Uint8Array,
  contentType: string,
  signal?: AbortSignal,
): Promise<{ etag: string | null; key: string; size: number }> {
  const config = requireConfig();
  const key = r2ObjectKey(logicalPath, config.keyPrefix);
  const { url, canonicalUri, host } = buildObjectUrl(config, key);
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const payloadHash = sha256Hex(bytes);
  const headers = signHeaders({
    config,
    method: 'PUT',
    canonicalUri,
    queryString: '',
    headers: {
      host,
      'content-type': contentType,
      'content-length': String(bytes.byteLength),
    },
    payloadHash,
  });
  let response: Response;
  try {
    response = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(bytes), signal });
  } catch {
    throw new StorageUnavailableError(503, 'STORAGE_UNAVAILABLE', 60, 'Could not connect to private audio storage.');
  }
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw toStorageError(response.status, bodyText, 'Could not save audio to private storage.');
  }
  return { etag: response.headers.get('etag'), key, size: bytes.byteLength };
}

export async function r2HeadObject(logicalPath: string, signal?: AbortSignal): Promise<R2ObjectMeta | null> {
  const config = requireConfig();
  const key = r2ObjectKey(logicalPath, config.keyPrefix);
  const { url, canonicalUri, host } = buildObjectUrl(config, key);
  const headers = signHeaders({
    config,
    method: 'HEAD',
    canonicalUri,
    queryString: '',
    headers: { host },
    payloadHash: EMPTY_SHA256,
  });
  let response: Response;
  try {
    response = await fetch(url, { method: 'HEAD', headers, signal });
  } catch {
    throw new StorageUnavailableError(503, 'STORAGE_UNAVAILABLE', 60, 'Could not connect to private audio storage.');
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw toStorageError(response.status, bodyText, 'Could not inspect audio metadata.');
  }
  const lastModifiedHeader = response.headers.get('last-modified');
  const parsedDate = lastModifiedHeader ? new Date(lastModifiedHeader) : new Date(NaN);
  const size = Number(response.headers.get('content-length') ?? '0');
  return {
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    lastModified: Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date(NaN),
    etag: response.headers.get('etag'),
  };
}

export async function r2DeleteObject(logicalPath: string, signal?: AbortSignal): Promise<void> {
  const config = requireConfig();
  const key = r2ObjectKey(logicalPath, config.keyPrefix);
  const { url, canonicalUri, host } = buildObjectUrl(config, key);
  const headers = signHeaders({
    config,
    method: 'DELETE',
    canonicalUri,
    queryString: '',
    headers: { host },
    payloadHash: EMPTY_SHA256,
  });
  let response: Response;
  try {
    response = await fetch(url, { method: 'DELETE', headers, signal });
  } catch {
    throw new StorageUnavailableError(503, 'STORAGE_UNAVAILABLE', 60, 'Could not connect to private audio storage.');
  }
  if (response.status === 404 || response.status === 204 || response.ok) return;
  const bodyText = await response.text().catch(() => '');
  throw toStorageError(response.status, bodyText, 'Could not delete audio from private storage.');
}

export async function r2ListObjects(
  logicalPrefix: string,
  continuationToken?: string,
  maxKeys = 500,
  signal?: AbortSignal,
): Promise<{ objects: R2ListedObject[]; isTruncated: boolean; nextContinuationToken?: string }> {
  const config = requireConfig();
  const fullPrefix = logicalPrefix ? `${config.keyPrefix}${logicalPrefix.replace(/^\/+/, '')}` : config.keyPrefix;
  if (fullPrefix.includes('..')) throw new Error('Invalid R2 list prefix.');
  const { url, canonicalUri, host } = buildBucketUrl(config);
  const params: [string, string][] = [
    ['list-type', '2'],
    ['max-keys', String(Math.min(1000, Math.max(1, Math.floor(maxKeys))))],
  ];
  if (fullPrefix) params.push(['prefix', fullPrefix]);
  if (continuationToken) params.push(['continuation-token', continuationToken]);
  const queryString = canonicalizeQuery(params);
  url.search = queryString;
  const headers = signHeaders({
    config,
    method: 'GET',
    canonicalUri,
    queryString,
    headers: { host },
    payloadHash: EMPTY_SHA256,
  });
  let response: Response;
  try {
    response = await fetch(url, { method: 'GET', headers, signal });
  } catch {
    throw new StorageUnavailableError(503, 'STORAGE_UNAVAILABLE', 60, 'Could not connect to private audio storage.');
  }
  const xml = await response.text().catch(() => '');
  if (!response.ok) {
    throw toStorageError(response.status, xml, 'Could not list objects in private storage.');
  }
  const objects: R2ListedObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const key = extractXmlTag(block, 'Key');
    if (!key) continue;
    const logicalPath = config.keyPrefix && key.startsWith(config.keyPrefix)
      ? key.slice(config.keyPrefix.length)
      : key;
    const size = Number(extractXmlTag(block, 'Size') ?? '0');
    const lastModifiedRaw = extractXmlTag(block, 'LastModified');
    const lastModified = lastModifiedRaw ? new Date(lastModifiedRaw) : new Date(NaN);
    objects.push({
      key,
      logicalPath,
      size: Number.isFinite(size) ? size : 0,
      lastModified,
      etag: extractXmlTag(block, 'ETag'),
    });
  }
  const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken') || undefined;
  return { objects, isTruncated, nextContinuationToken };
}
