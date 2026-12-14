import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { fetchViaExplicitProxy } from "../../src/chat/proxy-fetch.ts";

interface CertBundle {
  readonly key: Buffer;
  readonly cert: Buffer;
}

interface StartedServer {
  readonly server: net.Server;
  readonly port: number;
  close(): Promise<void>;
}

function listenNet(server: net.Server): Promise<StartedServer> {
  return new Promise((resolveListen, rejectListen) => {
    const sockets = new Set<net.Socket>();
    server.on("connection", (sock) => {
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
    });
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectListen(new Error("Failed to resolve server port"));
        return;
      }
      resolveListen({
        server,
        port: addr.port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) {
              if (!s.destroyed) s.destroy();
            }
            server.close(() => done());
          }),
      });
    });
  });
}

function generateTestCert(dir: string): CertBundle {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  const cnfPath = join(dir, "openssl.cnf");
  writeFileSync(
    cnfPath,
    [
      "[req]",
      "distinguished_name = dn",
      "x509_extensions = v3_req",
      "prompt = no",
      "[dn]",
      "CN = target.test",
      "[v3_req]",
      "subjectAltName = DNS:target.test,IP:127.0.0.1",
    ].join("\n"),
  );
  const res = spawnSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-config", cnfPath,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`openssl failed: ${res.stderr}`);
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

function encodeChunk(text: string): string {
  const buf = Buffer.from(text, "utf8");
  return `${buf.byteLength.toString(16)}\r\n${text}\r\n`;
}

// Bun 1.3.10's built-in `expect(promise).rejects.toThrow()` occasionally segfaults (0xC)
// when paired with rapid node:net socket teardown; capturing rejection explicitly is deterministic.
async function expectRejection(promise: Promise<unknown>, expectedSubstr: string): Promise<Error> {
  const err = await promise.then(() => null, (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  expect(err).not.toBeNull();
  expect(err!.message).toContain(expectedSubstr);
  return err!;
}

describe("fetchViaExplicitProxy", () => {
  let tmpDir: string;
  let certs: CertBundle;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "herdr-proxy-fetch-"));
    certs = generateTestCert(tmpDir);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("streams SSE over HTTPS CONNECT even when child process starts with NO_PROXY matching target and loopback", async () => {
    const releaseSecondChunk = Promise.withResolvers<void>();
    const firstChunkObserved = Promise.withResolvers<void>();
    let capturedConnectHead = "";
    let capturedInnerHead = "";

    const origin = await listenNet(
      tls.createServer({ key: certs.key, cert: certs.cert }, (socket) => {
        let reqBuf = "";
        socket.on("data", (chunk) => {
          reqBuf += chunk.toString("latin1");
          const sep = reqBuf.indexOf("\r\n\r\n");
          if (sep === -1) return;
          if (capturedInnerHead) return;
          capturedInnerHead = reqBuf.slice(0, sep);
          const headers = [
            "HTTP/1.1 200 OK",
            "Content-Type: text/event-stream",
            "Transfer-Encoding: chunked",
            "X-Multi: first",
            "X-Multi: second",
            "",
            "",
          ].join("\r\n");
          socket.write(headers + encodeChunk("data: {\"step\":1}\n\n"));
          void releaseSecondChunk.promise.then(() => {
            if (!socket.destroyed) {
              socket.write(encodeChunk("data: {\"step\":2}\n\n") + "0\r\n\r\n");
              socket.end();
            }
          });
        });
      }),
    );

    const proxy = await listenNet(
      net.createServer((clientSock) => {
        let buf = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          const sep = buf.indexOf("\r\n\r\n");
          if (sep === -1) return;
          clientSock.off("data", onData);
          capturedConnectHead = buf.subarray(0, sep).toString("latin1");
          const remainder = buf.subarray(sep + 4);
          const upstream = net.connect({ host: "127.0.0.1", port: origin.port }, () => {
            clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (remainder.length > 0) upstream.write(remainder);
            clientSock.pipe(upstream);
            upstream.pipe(clientSock);
          });
          upstream.on("error", () => clientSock.destroy());
          clientSock.on("error", () => upstream.destroy());
        };
        clientSock.on("data", onData);
      }),
    );

    // Control port so child can signal when it read chunk 1 before chunk 2 is released.
    const signalServer = await listenNet(
      net.createServer((sock) => {
        sock.once("data", () => {
          firstChunkObserved.resolve();
          releaseSecondChunk.resolve();
          sock.end("ok");
        });
      }),
    );

    try {
      const modulePath = resolve(import.meta.dir, "../../src/chat/proxy-fetch.ts");
      const caPath = join(tmpDir, "cert.pem");
      const script = `
        import * as net from "node:net";
        import { readFileSync } from "node:fs";
        import { fetchViaExplicitProxy } from ${JSON.stringify(modulePath)};

        const ca = readFileSync(${JSON.stringify(caPath)});
        const res = await fetchViaExplicitProxy("https://target.test:8443/v1/messages?beta=1", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "gateway-secret-key",
            "authorization": "Bearer gateway-bearer-token",
          },
          body: JSON.stringify({ hello: "world" }),
          redirect: "error",
          proxy: "http://proxy%20user:p%40ss%3Aword@127.0.0.1:${proxy.port}",
          connectTimeoutMs: 5000,
          tlsOptions: { ca },
        });
        if (res.status !== 200) throw new Error("unexpected status " + res.status);
        const multi = res.headers.get("x-multi");
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const first = await reader.read();
        const firstText = decoder.decode(first.value, { stream: true });
        if (!firstText.includes('{"step":1}') || firstText.includes('{"step":2}')) {
          throw new Error("first chunk not streamed incrementally: " + firstText);
        }
        await new Promise((done, fail) => {
          const s = net.connect({ host: "127.0.0.1", port: ${signalServer.port} }, () => s.write("go"));
          s.once("end", done);
          s.once("error", fail);
        });
        let rest = "";
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          rest += decoder.decode(next.value, { stream: true });
        }
        console.log(JSON.stringify({ firstText, rest, multi }));
      `;

      const { stdout, stderr, exitCode } = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((done, fail) => {
        const child = spawn(process.execPath, ["-e", script], {
          env: {
            ...process.env,
            NO_PROXY: "target.test,.test,127.0.0.1,localhost",
            no_proxy: "target.test,.test,127.0.0.1,localhost",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += d.toString("utf8"); });
        child.stderr.on("data", (d) => { err += d.toString("utf8"); });
        child.once("error", fail);
        child.once("close", (code) => done({ stdout: out, stderr: err, exitCode: code }));
      });
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const parsed = JSON.parse(stdout.trim()) as { firstText: string; rest: string; multi: string };
      expect(parsed.firstText).toContain('data: {"step":1}');
      expect(parsed.rest).toContain('data: {"step":2}');
      expect(parsed.multi).toContain("first");
      expect(parsed.multi).toContain("second");

      // Verify CONNECT headers carry proxy auth only and never leak gateway secrets.
      expect(capturedConnectHead).toContain("CONNECT target.test:8443 HTTP/1.1");
      expect(capturedConnectHead).toContain("Host: target.test:8443");
      const expectedAuth = `Basic ${Buffer.from("proxy user:p@ss:word", "utf8").toString("base64")}`;
      expect(capturedConnectHead).toContain(`Proxy-Authorization: ${expectedAuth}`);
      expect(capturedConnectHead).not.toContain("gateway-secret-key");
      expect(capturedConnectHead).not.toContain("gateway-bearer-token");
      expect(capturedConnectHead.toLowerCase()).not.toContain("x-api-key");

      // Verify inner HTTPS request has origin-form path + gateway headers.
      expect(capturedInnerHead).toContain("POST /v1/messages?beta=1 HTTP/1.1");
      expect(capturedInnerHead).toContain("Host: target.test:8443");
      expect(capturedInnerHead).toContain("x-api-key: gateway-secret-key");
      expect(capturedInnerHead).toContain("Accept-Encoding: identity");
    } finally {
      releaseSecondChunk.resolve();
      await Promise.all([signalServer.close(), proxy.close(), origin.close()]);
    }
  });

  it("forwards HTTP targets using absolute-form URI, skips 1xx responses, and handles 204 null body", async () => {
    const requests: string[] = [];
    const proxy = await listenNet(
      net.createServer((sock) => {
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
          const sep = data.indexOf("\r\n\r\n");
          if (sep === -1) return;
          const head = data.slice(0, sep);
          const clMatch = /content-length:\s*(\d+)/iu.exec(head);
          const expectedBody = clMatch ? Number.parseInt(clMatch[1]!, 10) : 0;
          const body = data.slice(sep + 4);
          if (Buffer.byteLength(body, "utf8") < expectedBody) return;
          requests.push(data);
          if (head.includes("/empty")) {
            sock.end("HTTP/1.1 204 No Content\r\nX-Empty: yes\r\n\r\n");
            return;
          }
          sock.write("HTTP/1.1 100 Continue\r\n\r\n");
          const reply = JSON.stringify({ ok: true, echoed: body });
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reply)}\r\n\r\n${reply}`,
          );
        });
      }),
    );

    try {
      const res = await fetchViaExplicitProxy("http://api.test:8080/v1/chat/completions?a=1", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer api-tok" },
        body: '{"ping":1}',
        proxy: `http://u1:s%40cret@127.0.0.1:${proxy.port}`,
        redirect: "error",
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, echoed: '{"ping":1}' });
      expect(requests[0]).toContain("POST http://api.test:8080/v1/chat/completions?a=1 HTTP/1.1");
      expect(requests[0]).toContain("Proxy-Connection: close");
      expect(requests[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from("u1:s@cret").toString("base64")}`);
      expect(requests[0]).toContain("authorization: Bearer api-tok");

      const emptyRes = await fetchViaExplicitProxy("http://api.test/empty", {
        method: "GET",
        proxy: `http://127.0.0.1:${proxy.port}`,
      });
      expect(emptyRes.status).toBe(204);
      expect(emptyRes.body).toBeNull();
      expect(emptyRes.headers.get("x-empty")).toBe("yes");
    } finally {
      await proxy.close();
    }
  });

  it("unshifts trailing head bytes after CONNECT 200 into the TLS upgrade without losing bytes", async () => {
    // Proxy writes 200 Connection Established plus a trailing TLS 1.2 Fatal Alert (handshake_failure)
    // in the exact same TCP write. If head bytes were dropped, TLS would hang waiting for ServerHello
    // until timeout; unshifting them causes TLS to immediately process the alert and fail fast.
    const tlsFatalHandshakeFailure = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]);
    const proxy = await listenNet(
      net.createServer((sock) => {
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          const head = Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "latin1");
          sock.write(Buffer.concat([head, tlsFatalHandshakeFailure]));
        });
      }),
    );

    try {
      const started = Date.now();
      const err = await fetchViaExplicitProxy("https://target.test/v1/messages", {
        method: "POST",
        proxy: `http://127.0.0.1:${proxy.port}`,
        connectTimeoutMs: 5_000,
        tlsOptions: { ca: certs.cert },
      }).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toContain("TLS handshake failed");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await proxy.close();
    }
  });

  it("redacts proxy credentials and response body on CONNECT 407 failure", async () => {
    const proxy = await listenNet(
      net.createServer((sock) => {
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          sock.end(
            [
              "HTTP/1.1 407 Proxy Authentication Required",
              'Proxy-Authenticate: Basic realm="internal-secret-realm"',
              "Content-Length: 26",
              "",
              "sensitive-proxy-error-body",
            ].join("\r\n"),
          );
        });
      }),
    );

    try {
      const proxyPass = "ultra-secret-proxy-pass";
      const basicB64 = Buffer.from(`alice:${proxyPass}`).toString("base64");
      const err = await fetchViaExplicitProxy("https://target.test/v1/messages", {
        method: "POST",
        proxy: `http://alice:${proxyPass}@127.0.0.1:${proxy.port}`,
      }).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toBe("proxy CONNECT failed (HTTP 407)");
      for (const secret of ["alice", proxyPass, basicB64, "internal-secret-realm", "sensitive-proxy-error-body"]) {
        expect(err!.message).not.toContain(secret);
      }
    } finally {
      await proxy.close();
    }
  });

  it("rejects 3xx redirects with TypeError when redirect is error and closes the socket", async () => {
    const closed = Promise.withResolvers<void>();
    const proxy = await listenNet(
      net.createServer((sock) => {
        sock.once("close", () => closed.resolve());
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          sock.write("HTTP/1.1 302 Found\r\nLocation: https://evil.test/steal\r\nContent-Length: 4\r\n\r\nbody");
        });
      }),
    );

    try {
      const err = await fetchViaExplicitProxy("http://api.test/v1/messages", {
        method: "POST",
        headers: { "x-api-key": "keep-me-safe" },
        redirect: "error",
        proxy: `http://127.0.0.1:${proxy.port}`,
      }).then(() => null, (e: unknown) => e);
      expect(err instanceof TypeError).toBe(true);
      expect((err as Error).message).toContain("Redirect");
      await closed.promise;
    } finally {
      await proxy.close();
    }
  });

  it("transparently decompresses gzip responses and strips content-encoding and content-length headers", async () => {
    const payload = "data: {\"text\":\"hello gzip stream\"}\n\n";
    const compressed = zlib.gzipSync(Buffer.from(payload, "utf8"));
    const proxy = await listenNet(
      net.createServer((sock) => {
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          const head = Buffer.from(
            [
              "HTTP/1.1 200 OK",
              "Content-Type: text/event-stream",
              "Content-Encoding: gzip",
              `Content-Length: ${compressed.byteLength}`,
              "",
              "",
            ].join("\r\n"),
            "latin1",
          );
          sock.end(Buffer.concat([head, compressed]));
        });
      }),
    );

    try {
      const res = await fetchViaExplicitProxy("http://api.test/v1/messages", {
        method: "POST",
        proxy: `http://127.0.0.1:${proxy.port}`,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("content-length")).toBeNull();
      expect(await res.text()).toBe(payload);
    } finally {
      await proxy.close();
    }
  });

  it("rejects corrupt or truncated gzip responses after socket EOF instead of hanging", async () => {
    const valid = zlib.gzipSync(Buffer.from("payload that will be truncated before gzip trailer", "utf8"));
    const truncated = valid.subarray(0, Math.max(4, valid.byteLength - 6));
    const garbage = Buffer.from("not-valid-gzip-bytes-at-all", "utf8");

    const proxy = await listenNet(
      net.createServer((sock) => {
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          const body = seen.includes("/truncated") ? truncated : garbage;
          const head = Buffer.from(
            [
              "HTTP/1.1 200 OK",
              "Content-Type: text/event-stream",
              "Content-Encoding: gzip",
              `Content-Length: ${body.byteLength}`,
              "",
              "",
            ].join("\r\n"),
            "latin1",
          );
          sock.end(Buffer.concat([head, body]));
        });
      }),
    );

    try {
      const resBad = await fetchViaExplicitProxy("http://api.test/corrupt", {
        method: "POST",
        proxy: `http://127.0.0.1:${proxy.port}`,
      });
      await expectRejection(resBad.text(), "response decompression failed");

      const resTrunc = await fetchViaExplicitProxy("http://api.test/truncated", {
        method: "POST",
        proxy: `http://127.0.0.1:${proxy.port}`,
      });
      await expectRejection(resTrunc.text(), "response decompression failed");
    } finally {
      await proxy.close();
    }
  });

  it("cleans up sockets on AbortSignal during handshake/streaming, reader.cancel(), and connectTimeoutMs (without killing long SSE)", async () => {
    // 1. Pre-aborted signal rejects immediately without touching network.
    const pre = new AbortController();
    pre.abort(new Error("already aborted"));
    await expectRejection(
      fetchViaExplicitProxy("https://target.test/v1", { proxy: "http://127.0.0.1:1", signal: pre.signal }),
      "already aborted",
    );

    // 2. Abort during stalled CONNECT closes socket promptly.
    const connectClosed = Promise.withResolvers<void>();
    const stallProxy = await listenNet(
      net.createServer((sock) => {
        sock.once("close", () => connectClosed.resolve());
      }),
    );
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("user cancelled connect")), 40);
      await expectRejection(
        fetchViaExplicitProxy("https://target.test/v1", {
          proxy: `http://127.0.0.1:${stallProxy.port}`,
          signal: ac.signal,
          connectTimeoutMs: 5_000,
        }),
        "user cancelled connect",
      );
      await connectClosed.promise;

      // 3. connectTimeoutMs triggers when proxy never replies.
      await expectRejection(
        fetchViaExplicitProxy("https://target.test/v1", {
          proxy: `http://127.0.0.1:${stallProxy.port}`,
          connectTimeoutMs: 80,
        }),
        "proxy connection timed out",
      );
    } finally {
      await stallProxy.close();
    }

    // 4. Streaming abort & reader.cancel(), plus long SSE surviving past connectTimeoutMs.
    let closedCount = 0;
    const allClosed = Promise.withResolvers<void>();
    const streamProxy = await listenNet(
      net.createServer((sock) => {
        sock.once("close", () => {
          closedCount += 1;
          if (closedCount >= 2) allClosed.resolve();
        });
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          sock.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" + encodeChunk("first\n"));
          if (seen.includes("/long-sse")) {
            setTimeout(() => {
              if (!sock.destroyed) sock.end(encodeChunk("after-connect-timeout\n") + "0\r\n\r\n");
            }, 140);
          }
        });
      }),
    );

    try {
      // 4a. Abort mid-stream
      const streamAc = new AbortController();
      const resAbort = await fetchViaExplicitProxy("http://api.test/abort-stream", {
        proxy: `http://127.0.0.1:${streamProxy.port}`,
        signal: streamAc.signal,
      });
      const r1 = resAbort.body!.getReader();
      expect(new TextDecoder().decode((await r1.read()).value)).toBe("first\n");
      streamAc.abort(new Error("abort mid stream"));
      await expectRejection(r1.read(), "abort mid stream");

      // 4b. reader.cancel() mid-stream
      const resCancel = await fetchViaExplicitProxy("http://api.test/cancel-stream", {
        proxy: `http://127.0.0.1:${streamProxy.port}`,
      });
      const r2 = resCancel.body!.getReader();
      expect(new TextDecoder().decode((await r2.read()).value)).toBe("first\n");
      await r2.cancel();
      await allClosed.promise;

      // 4c. Long SSE body outlives connectTimeoutMs (80ms) once headers arrive.
      const resLong = await fetchViaExplicitProxy("http://api.test/long-sse", {
        proxy: `http://127.0.0.1:${streamProxy.port}`,
        connectTimeoutMs: 80,
      });
      expect(await resLong.text()).toBe("first\nafter-connect-timeout\n");
    } finally {
      await streamProxy.close();
    }
  });

  it("supports HTTPS proxies (TLS to proxy + HTTP absolute-form forwarding)", async () => {
    const tlsProxy = await listenNet(
      tls.createServer({ key: certs.key, cert: certs.cert }, (sock) => {
        let seen = "";
        sock.on("data", (chunk) => {
          seen += chunk.toString("latin1");
          if (!seen.includes("\r\n\r\n")) return;
          const body = "via-https-proxy";
          sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        });
      }),
    );
    try {
      const res = await fetchViaExplicitProxy("http://api.test/ping", {
        method: "GET",
        proxy: `https://127.0.0.1:${tlsProxy.port}`,
        tlsOptions: { ca: certs.cert },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("via-https-proxy");
    } finally {
      await tlsProxy.close();
    }
  });

  it("rejects invalid proxy or target URLs/protocols without leaking credentials", async () => {
    const cases = [
      { url: "https://target.test/v1", proxy: "socks5://bob:topsecret@127.0.0.1:7897", expected: "Unsupported proxy URL protocol" },
      { url: "https://target.test/v1", proxy: "file:///etc/passwd", expected: "Unsupported proxy URL protocol" },
      { url: "https://target.test/v1", proxy: "not a url bob:topsecret", expected: "Invalid proxy URL" },
      { url: "ftp://target.test/v1", proxy: "http://127.0.0.1:7897", expected: "Unsupported target URL protocol" },
    ];
    for (const c of cases) {
      const err = await fetchViaExplicitProxy(c.url, { proxy: c.proxy }).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toBe(c.expected);
      expect(err!.message).not.toContain("topsecret");
      expect(err!.message).not.toContain("bob");
    }
  });
});
