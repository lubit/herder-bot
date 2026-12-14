import * as net from "node:net";
import type { Duplex } from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";

export interface ExplicitProxyFetchInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly redirect?: "error";
  readonly proxy: string;
  readonly connectTimeoutMs?: number;
  readonly tlsOptions?: {
    readonly ca?: string | Buffer | readonly (string | Buffer)[];
  };
}

interface ParsedAuthority {
  readonly url: URL;
  readonly bareHost: string;
  readonly authorityHost: string;
  readonly port: number;
  readonly authority: string;
  readonly hostHeader: string;
}

interface ParsedHttpHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly remainder: Buffer;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_INFO_RESPONSES = 8;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const HEADER_TOKEN_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
const RESERVED_HEADERS = new Set([
  "host",
  "connection",
  "proxy-connection",
  "proxy-authorization",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
]);

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === "string" && signal.reason ? signal.reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

function safeError(stage: string, err?: unknown): Error {
  const code = err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : "";
  return new Error(code ? `${stage} failed (${code})` : `${stage} failed`);
}

function parseHttpUrl(raw: string, label: string): ParsedAuthority {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label} URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported ${label} URL protocol`);
  }
  const rawHost = url.hostname;
  if (!rawHost || /[\r\n\0\s]/u.test(rawHost)) {
    throw new Error(`Invalid ${label} URL host`);
  }
  const bareHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const authorityHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  const port = url.port ? Number.parseInt(url.port, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid ${label} URL port`);
  }
  const authority = `${authorityHost}:${port}`;
  const hostHeader = port === defaultPort ? authorityHost : authority;
  return { url, bareHost, authorityHost, port, authority, hostHeader };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = safeDecode(proxyUrl.username);
  const pass = safeDecode(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function buildTlsOptions(bareHost: string, tlsOptions?: ExplicitProxyFetchInit["tlsOptions"]): tls.ConnectionOptions {
  const opts: tls.ConnectionOptions = { rejectUnauthorized: true };
  if (net.isIP(bareHost) === 0) {
    opts.servername = bareHost;
  }
  if (tlsOptions?.ca !== undefined) {
    const ca = tlsOptions.ca;
    opts.ca = typeof ca === "string" || Buffer.isBuffer(ca) ? ca : [...ca];
  }
  return opts;
}

function validateMethod(raw: string | undefined): string {
  const method = (raw ?? "GET").trim().toUpperCase();
  if (!method || !HEADER_TOKEN_RE.test(method)) {
    throw new Error("Invalid HTTP method");
  }
  return method;
}

function validateHeader(name: string, value: string): [string, string] {
  const cleanName = name.trim();
  if (!cleanName || !HEADER_TOKEN_RE.test(cleanName)) {
    throw new Error("Invalid HTTP header name");
  }
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Invalid HTTP header value");
  }
  return [cleanName, value];
}

function attachSocketErrorGuard(socket: net.Socket): void {
  socket.on("error", () => {
    // Guard against unhandled error events during teardown or abort.
  });
}

interface HandshakeGuard {
  readonly check: () => Error | null;
  readonly onCancel: (fn: (err: Error) => void) => () => void;
}

function waitForConnect(
  socket: net.Socket,
  eventName: "connect" | "secureConnect",
  stage: string,
  guard: HandshakeGuard,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const canceled = guard.check();
    if (canceled) {
      reject(canceled);
      return;
    }
    let settled = false;
    const unreg = guard.onCancel((err) => finish(err));
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      unreg();
      socket.off(eventName, onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) reject(err);
      else resolve();
    };
    const onReady = () => finish();
    const onError = (err: unknown) => finish(guard.check() ?? safeError(stage, err));
    const onClose = () => finish(guard.check() ?? safeError(stage));
    socket.once(eventName, onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function writeAll(socket: net.Socket, data: Buffer, stage: string, guard: HandshakeGuard): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const canceled = guard.check();
    if (canceled) {
      reject(canceled);
      return;
    }
    if (socket.destroyed) {
      reject(safeError(stage));
      return;
    }
    let settled = false;
    const unreg = guard.onCancel((err) => finish(err));
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      unreg();
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: unknown) => finish(guard.check() ?? safeError(stage, err));
    const onClose = () => finish(guard.check() ?? safeError(stage));
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.write(data, (err) => {
      if (err) finish(guard.check() ?? safeError(stage, err));
      else finish();
    });
  });
}

function parseHeaderBlock(block: Buffer, stage: string): Omit<ParsedHttpHead, "remainder"> {
  const text = block.toString("latin1");
  const lines = text.split("\r\n");
  const statusLine = lines[0] ?? "";
  const match = /^HTTP\/\d\.\d[ \t]+(\d{3})(?:[ \t]+(.*))?$/u.exec(statusLine);
  if (!match) {
    throw new Error(`${stage} failed (invalid status line)`);
  }
  const status = Number.parseInt(match[1]!, 10);
  const statusText = (match[2] ?? "").trim();
  const headers: [string, string][] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new Error(`${stage} failed (invalid header)`);
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    headers.push([name, value]);
  }
  return { status, statusText, headers };
}

function readHttpHead(
  socket: net.Socket,
  initial: Buffer,
  stage: string,
  guard: HandshakeGuard,
): Promise<ParsedHttpHead> {
  return new Promise<ParsedHttpHead>((resolve, reject) => {
    const canceled = guard.check();
    if (canceled) {
      reject(canceled);
      return;
    }
    let acc = initial;
    let settled = false;
    let unreg: (() => void) | null = null;

    const tryParse = (): boolean => {
      const sep = acc.indexOf("\r\n\r\n");
      if (sep !== -1) {
        if (sep > MAX_HEADER_BYTES) {
          finish(new Error(`${stage} failed (headers too large)`));
          return true;
        }
        try {
          const parsed = parseHeaderBlock(acc.subarray(0, sep), stage);
          const remainder = acc.subarray(sep + 4);
          finish(undefined, { ...parsed, remainder });
        } catch (err) {
          finish(err instanceof Error ? err : safeError(stage, err));
        }
        return true;
      }
      if (acc.length > MAX_HEADER_BYTES) {
        finish(new Error(`${stage} failed (headers too large)`));
        return true;
      }
      return false;
    };

    const finish = (err?: Error, head?: ParsedHttpHead) => {
      if (settled) return;
      settled = true;
      unreg?.();
      unreg = null;
      if (!err && !socket.destroyed) socket.pause();
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) reject(err);
      else resolve(head!);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
      acc = acc.length === 0 ? buf : Buffer.concat([acc, buf]);
      tryParse();
    };
    const onEnd = () => finish(guard.check() ?? new Error(`${stage} failed (unexpected EOF)`));
    const onError = (err: unknown) => finish(guard.check() ?? safeError(stage, err));
    const onClose = () => finish(guard.check() ?? new Error(`${stage} failed (connection closed)`));

    if (tryParse()) return;
    unreg = guard.onCancel((err) => finish(err));
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.resume();
  });
}

async function readFinalHttpHead(
  socket: net.Socket,
  initial: Buffer,
  stage: string,
  guard: HandshakeGuard,
): Promise<ParsedHttpHead> {
  let buf = initial;
  for (let i = 0; i <= MAX_INFO_RESPONSES; i += 1) {
    const head = await readHttpHead(socket, buf, stage, guard);
    if (head.status >= 100 && head.status < 200 && head.status !== 101) {
      buf = head.remainder;
      continue;
    }
    return head;
  }
  throw new Error(`${stage} failed (too many 1xx responses)`);
}

function buildRequestBuffer(
  method: string,
  requestTarget: string,
  hostHeader: string,
  headers: Record<string, string> | undefined,
  body: string | undefined,
  extraHeaders: readonly (readonly [string, string])[],
): Buffer {
  if (/[\r\n\0]/u.test(requestTarget)) {
    throw new Error("Invalid HTTP request target");
  }
  const lines: string[] = [
    `${method} ${requestTarget} HTTP/1.1`,
    `Host: ${hostHeader}`,
    ...extraHeaders.map(([k, v]) => `${k}: ${v}`),
    "Connection: close",
    "Accept-Encoding: identity",
  ];
  const bodyBuf = body !== undefined ? Buffer.from(body, "utf8") : undefined;
  if (bodyBuf !== undefined) {
    lines.push(`Content-Length: ${bodyBuf.byteLength}`);
  } else if (method === "POST" || method === "PUT" || method === "PATCH") {
    lines.push("Content-Length: 0");
  }
  if (headers) {
    for (const [rawKey, rawVal] of Object.entries(headers)) {
      if (rawVal === undefined) continue;
      const [key, val] = validateHeader(rawKey, String(rawVal));
      if (RESERVED_HEADERS.has(key.toLowerCase())) continue;
      lines.push(`${key}: ${val}`);
    }
  }
  const headBuf = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
  return bodyBuf && bodyBuf.byteLength > 0 ? Buffer.concat([headBuf, bodyBuf]) : headBuf;
}

class ChunkedDecoder {
  private state: "size" | "data" | "data-crlf" | "trailers" | "done" = "size";
  private buf: Buffer = Buffer.alloc(0);
  private remaining = 0;

  push(chunk: Buffer, onData: (data: Buffer) => void): boolean {
    if (this.state === "done") return true;
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);

    for (;;) {
      if (this.state === "size") {
        const crlf = this.buf.indexOf("\r\n");
        if (crlf === -1) {
          if (this.buf.length > MAX_HEADER_BYTES) throw new Error("Response chunk header too large");
          return false;
        }
        const line = this.buf.subarray(0, crlf).toString("latin1");
        this.buf = this.buf.subarray(crlf + 2);
        const semi = line.indexOf(";");
        const hex = (semi === -1 ? line : line.slice(0, semi)).trim();
        if (!/^[0-9a-fA-F]+$/u.test(hex)) {
          throw new Error("Invalid chunked transfer size");
        }
        const size = Number.parseInt(hex, 16);
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new Error("Invalid chunked transfer size");
        }
        if (size === 0) {
          this.state = "trailers";
          continue;
        }
        this.remaining = size;
        this.state = "data";
        continue;
      }

      if (this.state === "data") {
        if (this.buf.length === 0) return false;
        const take = Math.min(this.remaining, this.buf.length);
        const slice = this.buf.subarray(0, take);
        this.buf = this.buf.subarray(take);
        this.remaining -= take;
        onData(slice);
        if (this.remaining === 0) {
          this.state = "data-crlf";
          continue;
        }
        return false;
      }

      if (this.state === "data-crlf") {
        if (this.buf.length < 2) return false;
        if (this.buf[0] !== 0x0d || this.buf[1] !== 0x0a) {
          throw new Error("Invalid chunked transfer terminator");
        }
        this.buf = this.buf.subarray(2);
        this.state = "size";
        continue;
      }

      if (this.state === "trailers") {
        if (this.buf.length < 2) return false;
        if (this.buf[0] === 0x0d && this.buf[1] === 0x0a) {
          this.buf = this.buf.subarray(2);
          this.state = "done";
          return true;
        }
        const end = this.buf.indexOf("\r\n\r\n");
        if (end === -1) {
          if (this.buf.length > MAX_HEADER_BYTES) throw new Error("Response trailers too large");
          return false;
        }
        this.buf = this.buf.subarray(end + 4);
        this.state = "done";
        return true;
      }

      return true;
    }
  }

  isDone(): boolean {
    return this.state === "done";
  }
}

function createDecompressor(encoding: string | null): Duplex | null {
  const norm = encoding?.split(",")[0]?.trim().toLowerCase() ?? "";
  if (!norm || norm === "identity") return null;
  if (norm === "gzip" || norm === "x-gzip") {
    return zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH });
  }
  if (norm === "deflate") {
    return zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH });
  }
  if (norm === "br") {
    return zlib.createBrotliDecompress();
  }
  return null;
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get("content-length")?.trim();
  if (!raw) return null;
  if (!/^\d+$/u.test(raw)) {
    throw new Error("Invalid response Content-Length");
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid response Content-Length");
  }
  return value;
}

function isChunked(headers: Headers): boolean {
  const raw = headers.get("transfer-encoding");
  if (!raw) return false;
  return raw.split(",").some((token) => token.trim().toLowerCase() === "chunked");
}

function createResponseBodyStream(
  socket: net.Socket,
  initial: Buffer,
  headers: Headers,
  signal: AbortSignal | undefined,
  destroySockets: (abrupt?: boolean) => void,
): ReadableStream<Uint8Array> {
  const chunked = isChunked(headers);
  const contentLength = chunked ? null : parseContentLength(headers);
  const decompressor = createDecompressor(headers.get("content-encoding"));
  if (decompressor) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }

  const chunkDecoder = chunked ? new ChunkedDecoder() : null;
  let remainingBytes = contentLength ?? 0;
  let socketFinished = false;
  let streamFinished = false;
  let startedFeeding = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanupSocketListeners = () => {
    socket.off("data", onSocketData);
    socket.off("end", onSocketEnd);
    socket.off("error", onSocketError);
    socket.off("close", onSocketClose);
    if (decompressor) {
      decompressor.off("drain", onDecompressorDrain);
    }
  };

  const cleanupAllListeners = () => {
    cleanupSocketListeners();
    if (decompressor) {
      decompressor.off("data", onDecompressedData);
      decompressor.off("end", onDecompressedEnd);
      decompressor.off("error", onDecompressorError);
    }
    signal?.removeEventListener("abort", onAbort);
  };

  const abortAll = (err: Error) => {
    if (streamFinished) return;
    socketFinished = true;
    streamFinished = true;
    cleanupAllListeners();
    try {
      streamController?.error(err);
    } catch {
      // Ignore if controller is already closed or errored.
    }
    if (decompressor && !decompressor.destroyed) decompressor.destroy();
    destroySockets(true);
  };

  const finishSocketNormal = () => {
    if (socketFinished || streamFinished) return;
    socketFinished = true;
    cleanupSocketListeners();
    destroySockets(false);
    if (decompressor) {
      // Keep streamFinished=false so decompressor errors, AbortSignal, or reader.cancel()
      // can still settle the ReadableStream while gzip/deflate/br flushes asynchronously.
      decompressor.end();
      return;
    }
    streamFinished = true;
    cleanupAllListeners();
    try {
      streamController?.close();
    } catch {
      // Ignore double-close.
    }
  };

  const onDecompressorDrain = () => {
    if (!socketFinished && !streamFinished && !socket.destroyed) socket.resume();
  };

  const onDecompressedData = (chunk: Buffer | string) => {
    if (streamFinished) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
    try {
      streamController?.enqueue(bytes);
    } catch {
      return;
    }
    if ((streamController?.desiredSize ?? 1) <= 0) {
      decompressor?.pause();
    }
  };

  const onDecompressedEnd = () => {
    if (streamFinished) return;
    streamFinished = true;
    cleanupAllListeners();
    try {
      streamController?.close();
    } catch {
      // Ignore double-close.
    }
  };

  const onDecompressorError = (err: unknown) => {
    abortAll(signal?.aborted ? abortReason(signal) : safeError("response decompression", err));
  };

  const emitBodyChunk = (buf: Buffer) => {
    if (socketFinished || streamFinished || buf.length === 0) return;
    if (decompressor) {
      const ok = decompressor.write(buf);
      if (!ok && !socket.destroyed) socket.pause();
      return;
    }
    try {
      streamController?.enqueue(new Uint8Array(buf));
    } catch {
      return;
    }
    if ((streamController?.desiredSize ?? 1) <= 0 && !socket.destroyed) {
      socket.pause();
    }
  };

  const feedChunk = (chunk: Buffer) => {
    if (socketFinished || streamFinished || chunk.length === 0) return;
    if (chunkDecoder) {
      try {
        const done = chunkDecoder.push(chunk, emitBodyChunk);
        if (done) finishSocketNormal();
      } catch (err) {
        abortAll(err instanceof Error ? err : new Error("Invalid chunked response"));
      }
      return;
    }
    if (contentLength !== null) {
      const take = Math.min(remainingBytes, chunk.length);
      if (take > 0) {
        emitBodyChunk(chunk.subarray(0, take));
        remainingBytes -= take;
      }
      if (remainingBytes === 0) finishSocketNormal();
      return;
    }
    emitBodyChunk(chunk);
  };

  const onSocketData = (chunk: Buffer | string) => {
    feedChunk(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk);
  };

  const onSocketEnd = () => {
    if (socketFinished || streamFinished) return;
    if (chunkDecoder && !chunkDecoder.isDone()) {
      abortAll(new Error("Response stream ended before chunked terminator"));
      return;
    }
    if (contentLength !== null && remainingBytes > 0) {
      abortAll(new Error("Response stream ended before Content-Length"));
      return;
    }
    finishSocketNormal();
  };

  const onSocketError = (err: unknown) => {
    if (socketFinished || streamFinished) return;
    abortAll(signal?.aborted ? abortReason(signal) : safeError("response stream", err));
  };

  const onSocketClose = () => {
    if (!socketFinished && !streamFinished) onSocketEnd();
  };

  const onAbort = () => {
    abortAll(abortReason(signal!));
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal?.aborted) {
        abortAll(abortReason(signal));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (decompressor) {
        decompressor.pause();
        decompressor.on("drain", onDecompressorDrain);
        decompressor.on("data", onDecompressedData);
        decompressor.once("end", onDecompressedEnd);
        decompressor.on("error", onDecompressorError);
      }
    },
    pull() {
      if (!startedFeeding) {
        startedFeeding = true;
        if (contentLength === 0) {
          finishSocketNormal();
          return;
        }
        socket.on("data", onSocketData);
        socket.once("end", onSocketEnd);
        socket.once("error", onSocketError);
        socket.once("close", onSocketClose);
        if (initial.length > 0) {
          feedChunk(initial);
        }
        if (!socketFinished && !streamFinished) {
          if (socket.readableEnded || socket.destroyed) {
            onSocketEnd();
          } else {
            socket.resume();
          }
        }
      } else if (!socketFinished && !streamFinished && !socket.destroyed && !decompressor) {
        socket.resume();
      }
      if (!streamFinished && decompressor && !decompressor.destroyed) {
        decompressor.resume();
      }
    },
    cancel() {
      if (streamFinished) return;
      socketFinished = true;
      streamFinished = true;
      cleanupAllListeners();
      if (decompressor && !decompressor.destroyed) decompressor.destroy();
      destroySockets(true);
    },
  });
}

export async function fetchViaExplicitProxy(url: string, init: ExplicitProxyFetchInit): Promise<Response> {
  const signal = init.signal;
  if (signal?.aborted) {
    throw abortReason(signal);
  }

  const target = parseHttpUrl(url, "target");
  const proxy = parseHttpUrl(init.proxy, "proxy");
  const method = validateMethod(init.method);
  const proxyAuth = buildProxyAuthHeader(proxy.url);
  const connectTimeoutMs = init.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  let rawSocket: net.Socket | null = null;
  let activeSocket: net.Socket | null = null;
  let socketsDestroyed = false;
  let timeoutErr: Error | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelWaiters = new Set<(err: Error) => void>();

  const destroySockets = (abrupt = true) => {
    if (socketsDestroyed) return;
    socketsDestroyed = true;
    const sock = activeSocket ?? rawSocket;
    if (!sock || sock.destroyed) {
      if (rawSocket && rawSocket !== sock && !rawSocket.destroyed) rawSocket.destroy();
      return;
    }
    sock.pause();
    if (!abrupt && sock.writable) {
      sock.end();
    }
    const timer = setImmediate(() => {
      if (!sock.destroyed) sock.destroy();
      if (rawSocket && rawSocket !== sock && !rawSocket.destroyed) rawSocket.destroy();
    });
    timer.unref?.();
  };

  const notifyCancel = (err: Error) => {
    for (const waiter of [...cancelWaiters]) {
      waiter(err);
    }
    cancelWaiters.clear();
    destroySockets();
  };

  const clearHandshakeGuards = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    cancelWaiters.clear();
    signal?.removeEventListener("abort", onHandshakeAbort);
  };

  const onHandshakeAbort = () => {
    notifyCancel(abortReason(signal!));
  };

  const guard: HandshakeGuard = {
    check: () => {
      if (signal?.aborted) return abortReason(signal);
      if (timeoutErr) return timeoutErr;
      return null;
    },
    onCancel: (fn) => {
      cancelWaiters.add(fn);
      return () => { cancelWaiters.delete(fn); };
    },
  };

  if (connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)) {
    connectTimer = setTimeout(() => {
      connectTimer = null;
      timeoutErr = new Error("proxy connection timed out");
      notifyCancel(timeoutErr);
    }, connectTimeoutMs);
    connectTimer.unref?.();
  }
  signal?.addEventListener("abort", onHandshakeAbort, { once: true });

  try {
    if (proxy.url.protocol === "https:") {
      rawSocket = tls.connect({
        host: proxy.bareHost,
        port: proxy.port,
        ...buildTlsOptions(proxy.bareHost, init.tlsOptions),
      });
      attachSocketErrorGuard(rawSocket);
      activeSocket = rawSocket;
      await waitForConnect(rawSocket, "secureConnect", "proxy TLS connection", guard);
    } else {
      rawSocket = net.connect({ host: proxy.bareHost, port: proxy.port });
      attachSocketErrorGuard(rawSocket);
      activeSocket = rawSocket;
      await waitForConnect(rawSocket, "connect", "proxy connection", guard);
    }

    let requestBuf: Buffer;
    if (target.url.protocol === "https:") {
      const connectLines = [
        `CONNECT ${target.authority} HTTP/1.1`,
        `Host: ${target.authority}`,
        "Proxy-Connection: keep-alive",
        ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
      ];
      const connectBuf = Buffer.from(`${connectLines.join("\r\n")}\r\n\r\n`, "latin1");
      await writeAll(rawSocket, connectBuf, "proxy CONNECT", guard);
      const connectHead = await readFinalHttpHead(rawSocket, Buffer.alloc(0), "proxy CONNECT", guard);
      if (connectHead.status !== 200) {
        throw new Error(`proxy CONNECT failed (HTTP ${connectHead.status})`);
      }
      if (connectHead.remainder.length > 0) {
        rawSocket.unshift(connectHead.remainder);
      }

      const tlsSocket = tls.connect({
        socket: rawSocket,
        ...buildTlsOptions(target.bareHost, init.tlsOptions),
      });
      attachSocketErrorGuard(tlsSocket);
      activeSocket = tlsSocket;
      await waitForConnect(tlsSocket, "secureConnect", "TLS handshake", guard);

      const pathAndSearch = `${target.url.pathname || "/"}${target.url.search}`;
      requestBuf = buildRequestBuffer(method, pathAndSearch, target.hostHeader, init.headers, init.body, []);
    } else {
      const absoluteTarget = `${target.url.origin}${target.url.pathname || "/"}${target.url.search}`;
      const extra: [string, string][] = [["Proxy-Connection", "close"]];
      if (proxyAuth) extra.push(["Proxy-Authorization", proxyAuth]);
      requestBuf = buildRequestBuffer(method, absoluteTarget, target.hostHeader, init.headers, init.body, extra);
    }

    await writeAll(activeSocket, requestBuf, "proxy request", guard);
    const responseHead = await readFinalHttpHead(activeSocket, Buffer.alloc(0), "response headers", guard);
    const canceled = guard.check();
    if (canceled) throw canceled;

    if (init.redirect === "error" && REDIRECT_STATUSES.has(responseHead.status)) {
      throw new TypeError("Redirect not allowed");
    }

    const responseHeaders = new Headers();
    for (const [k, v] of responseHead.headers) {
      responseHeaders.append(k, v);
    }

    clearHandshakeGuards();

    if (method === "HEAD" || NULL_BODY_STATUSES.has(responseHead.status)) {
      destroySockets(false);
      return new Response(null, {
        status: responseHead.status,
        statusText: responseHead.statusText,
        headers: responseHeaders,
      });
    }

    const bodyStream = createResponseBodyStream(activeSocket, responseHead.remainder, responseHeaders, signal, destroySockets);
    return new Response(bodyStream, {
      status: responseHead.status,
      statusText: responseHead.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    clearHandshakeGuards();
    destroySockets();
    throw err;
  }
}
