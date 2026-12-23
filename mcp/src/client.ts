/**
 * Minimal Markaestro public API client for the MCP server.
 *
 * Deliberately self-contained (no dependency on @markaestro/sdk) so the MCP
 * package installs with `npx` alone. It keeps the two behaviours that matter
 * for an agent driving the API unattended: every mutation carries an
 * Idempotency-Key minted once per call, so a retry replays instead of
 * double-posting, and 429/5xx are retried with the server's Retry-After.
 */
import { readFile } from "node:fs/promises";
import dns from "node:dns/promises";
import net, { type LookupFunction } from "node:net";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { basename, extname } from "node:path";
import { randomBytes } from "node:crypto";
import { VERSION } from "./version";

export const DEFAULT_BASE_URL = "https://markaestro.com";

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
/** API calls are short; uploads to storage get longer. */
export const REQUEST_TIMEOUT_MS = 60_000;
export const UPLOAD_TIMEOUT_MS = 10 * 60_000;
export const MAX_MEDIA_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS = 3;

const DISALLOWED_DOWNLOAD_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "metadata.google.internal",
  "metadata.goog",
]);

const DISALLOWED_DOWNLOAD_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
];

function normalizeDownloadHost(host: string): string {
  const trimmed = host.trim();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unwrapped.replace(/\.+$/, "").toLowerCase();
}

function ipv4ToUint32(ip: string): number {
  return ip.split(".").reduce((acc, octet) => ((acc << 8) | Number.parseInt(octet, 10)) >>> 0, 0) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const v = ipv4ToUint32(ip);
  const ranges: Array<[number, number]> = [
    [ipv4ToUint32("0.0.0.0"), ipv4ToUint32("0.255.255.255")],
    [ipv4ToUint32("10.0.0.0"), ipv4ToUint32("10.255.255.255")],
    [ipv4ToUint32("100.64.0.0"), ipv4ToUint32("100.127.255.255")],
    [ipv4ToUint32("127.0.0.0"), ipv4ToUint32("127.255.255.255")],
    [ipv4ToUint32("169.254.0.0"), ipv4ToUint32("169.254.255.255")],
    [ipv4ToUint32("172.16.0.0"), ipv4ToUint32("172.31.255.255")],
    [ipv4ToUint32("192.0.0.0"), ipv4ToUint32("192.0.0.255")],
    [ipv4ToUint32("192.0.2.0"), ipv4ToUint32("192.0.2.255")],
    [ipv4ToUint32("192.168.0.0"), ipv4ToUint32("192.168.255.255")],
    [ipv4ToUint32("198.18.0.0"), ipv4ToUint32("198.19.255.255")],
    [ipv4ToUint32("198.51.100.0"), ipv4ToUint32("198.51.100.255")],
    [ipv4ToUint32("203.0.113.0"), ipv4ToUint32("203.0.113.255")],
    [ipv4ToUint32("224.0.0.0"), ipv4ToUint32("255.255.255.255")],
  ];
  return ranges.some(([start, end]) => v >= start && v <= end);
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.toLowerCase();
  if (ip.includes("%")) return null;
  let working = ip;
  let embeddedV4: [number, number] | null = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4 = working.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const o = v4.split(".").map((p) => Number.parseInt(p, 10));
    embeddedV4 = [((o[0] << 8) | o[1]) & 0xffff, ((o[2] << 8) | o[3]) & 0xffff];
    working = working.slice(0, lastColon);
    if (working.endsWith(":")) working = `${working}:`;
  }
  const targetCount = embeddedV4 ? 6 : 8;
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const token of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 2) {
    const left = parsePart(halves[0]);
    const right = parsePart(halves[1]);
    if (!left || !right) return null;
    const missing = targetCount - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parsePart(halves[0]);
    if (!parsed || parsed.length !== targetCount) return null;
    groups = parsed;
  }
  if (embeddedV4) groups.push(embeddedV4[0], embeddedV4[1]);
  return groups.length === 8 ? groups : null;
}

function isPrivateIp(address: string): boolean {
  const host = normalizeDownloadHost(address);
  const version = net.isIP(host);
  if (version === 4) return isPrivateIpv4(host);
  if (version !== 6) return true;
  const g = parseIpv6Groups(host);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  const v4From = (hi: number, lo: number) => `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return isPrivateIpv4(v4From(g6, g7));
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isPrivateIpv4(v4From(g6, g7));
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001 && (g1 === 0x0000 || (g1 === 0x0002 && g2 === 0) || g1 === 0x0db8)) return true;
  if (g0 === 0x2002) return isPrivateIpv4(v4From(g1, g2));
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00) return true;
  return false;
}

type PinnedAddress = { address: string; family: number };

async function assertPublicHttpUrl(rawUrl: string): Promise<{ url: URL; addresses: PinnedAddress[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${rawUrl} is not a valid http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${rawUrl} is not a public http(s) address.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${rawUrl} is not allowed to include credentials.`);
  }
  const host = normalizeDownloadHost(parsed.hostname);
  if (!host || DISALLOWED_DOWNLOAD_HOSTS.has(host) || DISALLOWED_DOWNLOAD_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`${rawUrl} is not a public http(s) address, so Markaestro will not download it.`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`${rawUrl} is not a public http(s) address, so Markaestro will not download it.`);
    }
    return { url: parsed, addresses: [{ address: host, family: net.isIP(host) }] };
  }
  let records: PinnedAddress[];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`${rawUrl} could not be resolved to a public address.`);
  }
  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new Error(`${rawUrl} is not a public http(s) address, so Markaestro will not download it.`);
  }
  return { url: parsed, addresses: records };
}

/**
 * GET `url` connecting only to the already-validated addresses, so a second DNS
 * answer (rebinding) cannot redirect the socket. TLS SNI and Host stay the URL's hostname.
 */
function pinnedGet(url: URL, addresses: PinnedAddress[], signal: AbortSignal): Promise<Response> {
  const lookup = ((_host: string, options: { all?: boolean; family?: number }, callback: (...args: unknown[]) => void) => {
    if (options?.all) return callback(null, addresses);
    const preferred = addresses.find((a) => !options?.family || a.family === options.family) ?? addresses[0]!;
    callback(null, preferred.address, preferred.family);
  }) as unknown as LookupFunction;
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method: "GET", lookup, signal }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
      }
      const status = res.statusCode ?? 502;
      const nullBody = status === 204 || status === 205 || status === 304;
      if (nullBody) res.resume();
      resolve(new Response(nullBody ? null : (Readable.toWeb(res) as unknown as BodyInit), { status, headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function readStreamWithLimit(response: Response, maxBytes: number, rawUrl: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${rawUrl} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB media download limit.`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`${rawUrl} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB media download limit.`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${rawUrl} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB media download limit.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function safeDefaultDownloadUrl(rawUrl: string, fetchImpl: typeof fetch): Promise<Response> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop += 1) {
    const { url: parsed, addresses } = await assertPublicHttpUrl(currentUrl);
    const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    // An injected fetch (tests, custom transports) owns its own connection policy.
    const response = fetchImpl === fetch
      ? await pinnedGet(parsed, addresses, signal)
      : await fetchImpl(parsed.toString(), { redirect: "manual", signal });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      if (hop === MAX_DOWNLOAD_REDIRECTS) {
        throw new Error(`${rawUrl} redirected more than ${MAX_DOWNLOAD_REDIRECTS} times.`);
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!response.ok) return response;
    const body = await readStreamWithLimit(response, MAX_MEDIA_DOWNLOAD_BYTES, rawUrl);
    const headers = new Headers();
    const contentType = response.headers.get("content-type");
    if (contentType) headers.set("content-type", contentType);
    return new Response(body as unknown as BodyInit, { status: response.status, headers });
  }
  throw new Error(`${rawUrl} redirected more than ${MAX_DOWNLOAD_REDIRECTS} times.`);
}

export class MarkaestroApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly userMessage?: string;
  readonly requestId?: string;
  readonly issues?: Array<{ channel?: string; code?: string; message: string }>;
  readonly retryAfterSeconds?: number;

  constructor(status: number, body: Record<string, unknown>, retryAfter?: string | null) {
    const code = typeof body.error === "string" ? body.error : `HTTP_${status}`;
    const message = typeof body.message === "string" ? body.message : typeof body.userMessage === "string" ? body.userMessage : code;
    super(message);
    this.name = "MarkaestroApiError";
    this.status = status;
    this.code = code;
    if (typeof body.userMessage === "string") this.userMessage = body.userMessage;
    if (typeof body.requestId === "string") this.requestId = body.requestId;
    if (Array.isArray(body.issues)) this.issues = body.issues as MarkaestroApiError["issues"];
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) this.retryAfterSeconds = seconds;
  }
}

export type ClientOptions = {
  apiKey: string;
  /**
   * When set, the client has no key: construction succeeds and every request
   * fails with this message. Lets the stdio server start and answer
   * introspection (tools/list) before a key is configured, which directory
   * health checks rely on.
   */
  unconfiguredMessage?: string;
  baseUrl?: string;
  maxRetries?: number;
  fetch?: typeof fetch;
  /** Injected for tests; defaults to the real sleep. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Whether `uploadMedia` may read a local file path. True for the stdio
   * package, where "local" is the user's machine. The hosted endpoint sets it
   * false: there, "local" would be the server's own disk.
   */
  allowLocalFiles?: boolean;
  /**
   * Downloads an http(s) `uploadMedia` source. Defaults to plain fetch; the
   * hosted endpoint passes one that refuses private addresses and caps size.
   */
  downloadUrl?: (url: string) => Promise<Response>;
};

export type Query = Record<string, string | number | boolean | undefined>;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
};

export function contentTypeFor(fileName: string): string | null {
  return MIME_BY_EXTENSION[extname(fileName).toLowerCase()] ?? null;
}

/** The given type, or the one the file extension implies. Throws when neither names one. */
export function resolveContentType(fileName: string, contentType?: string): string {
  const resolved = contentType ?? contentTypeFor(fileName);
  if (!resolved) {
    throw new Error(`Cannot infer the media type of ${fileName}; pass contentType (image/png, image/jpeg, image/webp, image/gif, video/mp4, video/quicktime, video/webm).`);
  }
  return resolved;
}

/** A pre-signed, single-object upload link. The URL carries its own authorization. */
export type UploadSession = {
  id: string;
  uploadUrl: string;
  uploadMethod?: string;
  uploadHeaders?: Record<string, string>;
  expiresAt?: string;
};

export class MarkaestroClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly allowLocalFiles: boolean;
  private readonly downloadUrl: (url: string) => Promise<Response>;
  private readonly unconfiguredMessage: string | null;

  constructor(options: ClientOptions) {
    this.unconfiguredMessage = options.unconfiguredMessage ?? null;
    if (!this.unconfiguredMessage && !/^mk_(live|test)_/.test(options.apiKey ?? "")) {
      throw new Error("MARKAESTRO_API_KEY must be an mk_live_ or mk_test_ key from Settings > API Access");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.allowLocalFiles = options.allowLocalFiles ?? true;
    const fetchImpl = this.fetchImpl;
    this.downloadUrl = options.downloadUrl ?? ((url) => safeDefaultDownloadUrl(url, fetchImpl));
  }

  get isTestKey(): boolean {
    return this.apiKey.startsWith("mk_test_");
  }

  /** Whether `uploadMedia` accepts a local file path (false on the hosted endpoint). */
  get readsLocalFiles(): boolean {
    return this.allowLocalFiles;
  }

  /** False when the client was built without a key (see `unconfiguredMessage`). */
  get isConfigured(): boolean {
    return this.unconfiguredMessage === null;
  }

  async request<T>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    if (this.unconfiguredMessage) throw new Error(this.unconfiguredMessage);
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": `markaestro-mcp/${VERSION}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && method !== "HEAD") {
      headers["Idempotency-Key"] = `mk_idem_${randomBytes(16).toString("hex")}`;
    }
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (RETRYABLE_STATUSES.has(response.status) && attempt < this.maxRetries) {
        const retryAfter = Number(response.headers.get("Retry-After")) || 2 ** attempt;
        await this.sleep(retryAfter * 1000);
        continue;
      }
      const text = await response.text();
      let parsed: Record<string, unknown>;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = { error: "MALFORMED_RESPONSE", message: text.slice(0, 200) };
      }
      if (!response.ok) throw new MarkaestroApiError(response.status, parsed, response.headers.get("Retry-After"));
      return parsed as T;
    }
  }

  /** Step one of a direct upload: reserve the bytes and get a signed link to PUT them to. */
  async createUploadSession(input: { fileName: string; contentType: string; sizeBytes: number }): Promise<UploadSession> {
    const { uploadSession } = await this.request<{ uploadSession: UploadSession }>(
      "POST",
      "/api/public/v1/media/upload-sessions",
      input,
    );
    return uploadSession;
  }

  /** Last step of a direct upload: verify the stored bytes and create the media asset. Safe to repeat. */
  async finalizeUploadSession(id: string): Promise<Record<string, unknown>> {
    const { asset } = await this.request<{ asset: Record<string, unknown> }>(
      "POST",
      `/api/public/v1/media/upload-sessions/${encodeURIComponent(id)}/finalize`,
    );
    return asset;
  }

  /**
   * Three-step direct upload: create a session, PUT the bytes to storage,
   * finalize. Returns the media asset. `source` is a local path, an http(s)
   * URL, or base64 bytes.
   */
  async uploadMedia(input: {
    source: string;
    fileName?: string;
    contentType?: string;
  }): Promise<Record<string, unknown>> {
    const { bytes, fileName, contentType } = await loadBytes(input, {
      allowLocalFiles: this.allowLocalFiles,
      downloadUrl: this.downloadUrl,
    });
    const { uploadUrl, uploadMethod, uploadHeaders, id } = await this.createUploadSession({ fileName, contentType, sizeBytes: bytes.byteLength });
    // The storage URL is pre-signed: no API key goes there.
    const put = await this.fetchImpl(uploadUrl, {
      method: uploadMethod ?? "PUT",
      headers: { "Content-Type": contentType, ...(uploadHeaders ?? {}) },
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      // Node's fetch accepts a Uint8Array; the DOM lib typing lags behind.
      body: bytes as unknown as BodyInit,
    });
    if (!put.ok) {
      throw new MarkaestroApiError(put.status, { error: "UPLOAD_PUT_FAILED", message: `Storage refused the upload (${put.status}).` });
    }
    return this.finalizeUploadSession(id);
  }
}

async function loadBytes(
  input: { source: string; fileName?: string; contentType?: string },
  sources: { allowLocalFiles: boolean; downloadUrl: (url: string) => Promise<Response> },
): Promise<{ bytes: Uint8Array; fileName: string; contentType: string }> {
  const { source } = input;
  let bytes: Uint8Array;
  let fileName = input.fileName;
  if (/^https?:\/\//i.test(source)) {
    const response = await sources.downloadUrl(source);
    if (!response.ok) throw new Error(`Could not download ${source} (${response.status})`);
    bytes = new Uint8Array(await response.arrayBuffer());
    fileName ??= basename(new URL(source).pathname) || "upload";
    input.contentType ??= response.headers.get("Content-Type")?.split(";")[0] ?? undefined;
  } else if (/^data:/.test(source)) {
    const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(source);
    if (!match) throw new Error("Malformed data: URL");
    bytes = match[2] ? new Uint8Array(Buffer.from(match[3], "base64")) : new TextEncoder().encode(decodeURIComponent(match[3]));
    input.contentType ??= match[1] || undefined;
    fileName ??= "upload";
  } else if (!sources.allowLocalFiles) {
    throw new Error("This server cannot read file paths. Get an upload link with create_media_upload and send the file to it, pass an http(s) URL or a data: URL instead, or run the local @markaestro/mcp package to upload files from this machine.");
  } else {
    bytes = new Uint8Array(await readFile(source));
    fileName ??= basename(source);
  }
  return { bytes, fileName, contentType: resolveContentType(fileName, input.contentType) };
}
