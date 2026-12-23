import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { createSecureServer } from "node:http2";
import { join } from "node:path";
import { createGzip } from "node:zlib";

const compressed = /^(text\/|application\/(json|javascript|manifest)|image\/svg)/;
// HTTP/2 forbids headers that describe one connection.
const connectionHeaders = new Set([
  "connection",
  "content-length",
  "host",
  "http2-settings",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);
const forwarded = (headers) =>
  Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !name.startsWith(":") && !connectionHeaders.has(name),
    ),
  );

/**
 * Stands in for Cloudflare's edge: HTTP/2 without a limit of six requests at a time, and
 * compressed text. Wrangler serves neither.
 */
export async function startFront({ port, workerPort, state }) {
  const [key, cert] = [join(state, "front.key"), join(state, "front.crt")];
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
      ...["-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost"],
    ],
    { stdio: "ignore" },
  );
  const agent = new Agent({ keepAlive: true, maxSockets: 64 });
  const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) });
  server.on("request", (incoming, outgoing) => {
    outgoing.stream.on("error", () => {});
    const upstream = request(
      {
        host: "127.0.0.1",
        port: workerPort,
        agent,
        method: incoming.method,
        path: incoming.url,
        headers: { ...forwarded(incoming.headers), host: incoming.authority },
      },
      (response) => {
        const headers = forwarded(response.headers);
        const zip =
          incoming.headers["accept-encoding"]?.includes("gzip") &&
          response.statusCode === 200 &&
          !headers["content-encoding"] &&
          compressed.test(headers["content-type"] ?? "");
        if (zip) headers["content-encoding"] = "gzip";
        outgoing.writeHead(response.statusCode, headers);
        response.on("error", () => outgoing.stream.close());
        if (zip) response.pipe(createGzip({ level: 5 })).pipe(outgoing);
        else response.pipe(outgoing);
      },
    );
    upstream.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return () => {
    server.close();
    agent.destroy();
  };
}
