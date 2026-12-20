import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const defaultChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function loadReceipt(chromePath, source) {
  const target = new URL(source.url);
  if (
    target.origin !== "https://app.lemonsqueezy.com" ||
    target.username ||
    target.password ||
    !target.pathname.startsWith("/my-orders/")
  ) {
    throw new Error("unsafe_receipt_url");
  }
  if (source.kind === "invoice") {
    const response = await fetch(target, {
      headers: { Accept: "application/pdf" },
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    const type = response?.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (
      response?.status === 200 &&
      !response.headers.has("content-range") &&
      response.body &&
      ["application/pdf", "application/octet-stream"].includes(type)
    ) {
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 5 * 1024 * 1024) throw new Error("receipt_pdf_too_large");
        chunks.push(chunk);
      }
      const pdf = Buffer.concat(chunks, size);
      if (
        pdf.subarray(0, 5).toString() === "%PDF-" &&
        /%%EOF\s*$/.test(pdf.subarray(-1024).toString())
      ) {
        return pdf;
      }
    } else {
      await response?.body?.cancel();
    }
  }
  return printReceipt(chromePath, target, source);
}

async function printReceipt(chromePath, target, source) {
  const profile = await mkdtemp(join(tmpdir(), "ownkey-receipt-"));
  const chrome = spawn(
    chromePath,
    ["--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" },
  );
  let stopped = false;
  const exited = once(chrome, "exit").finally(() => {
    stopped = true;
  });
  exited.catch(() => {});
  let socket;
  try {
    let port;
    for (let attempt = 0; attempt < 50 && !port && !stopped; attempt++) {
      await sleep(200);
      const endpoint = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
      port = endpoint.split("\n")[0];
    }
    if (!port) throw new Error("chrome_start_failed");

    const tabs = await (
      await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
    ).json();
    socket = new WebSocket(tabs.find((tab) => tab.type === "page").webSocketDebuggerUrl);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });

    let sequence = 0;
    async function call(method, params = {}) {
      const id = ++sequence;
      const signal = AbortSignal.timeout(8000);
      const messages = on(socket, "message", { signal });
      try {
        socket.send(JSON.stringify({ id, method, params }));
        for await (const [{ data }] of messages) {
          const message = JSON.parse(data);
          if (message.id !== id) continue;
          if (message.error) throw new Error("chrome_command_failed");
          return message.result;
        }
      } finally {
        await messages.return();
      }
    }

    const navigation = await call("Page.navigate", { url: target.href });
    if (navigation.errorText) throw new Error("receipt_navigation_failed");
    const isOrder = source.kind === "order";
    const matchesOrder = isOrder ? new RegExp(`(?<!\\d)${Number(source.text)}(?!\\d)`) : null;
    const expression = `({
      path: location.origin + location.pathname,
      body: document.body?.innerText ?? "",
      headings: [...document.querySelectorAll("h1,h2,h3")].map(element => element.innerText)
    })`;

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await sleep(500);
      const evaluation = await call("Runtime.evaluate", { expression, returnByValue: true });
      const page = evaluation.result.value;
      if (page?.path !== target.origin + target.pathname) continue;
      const heading = isOrder ? /order|receipt/i : /invoice/i;
      if (!page.headings.some((text) => heading.test(text))) continue;
      const matches = isOrder ? matchesOrder.test(page.body) : page.body.includes(source.text);
      if (!matches) continue;
      const { data } = await call("Page.printToPDF", { printBackground: true });
      return Buffer.from(data, "base64");
    }
    throw new Error("receipt_not_rendered");
  } finally {
    socket?.close();
    if (!stopped) chrome.kill();
    await Promise.race([exited.catch(() => {}), sleep(3000, undefined, { ref: false })]);
    if (!stopped) {
      chrome.kill("SIGKILL");
      await exited.catch(() => {});
    }
    // Chromium helper processes can still write to the profile for a moment after it exits.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      origin: { type: "string" },
      connection: { type: "string" },
      chrome: { type: "string", default: defaultChrome },
      apply: { type: "boolean", default: false },
    },
  });
  const apiKey = process.env.OWNKEY_API_KEY;
  if (!values.origin || !values.connection || !apiKey) throw new Error("missing_configuration");
  const origin = new URL(values.origin);
  const local = ["localhost", "127.0.0.1", "[::1]", "api.localhost"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && local)) {
    throw new Error("unsafe_api_origin");
  }

  const path = `/v1/connections/${encodeURIComponent(values.connection)}/lemon-receipts`;
  async function request(method, endpoint, body, contentType) {
    const response = await fetch(new URL(endpoint, origin), {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": contentType },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`ownkey_http_${response.status}`);
    return data;
  }

  const totals = { checked: 0, already_copied: 0, missing: 0, copied: 0, failed: 0 };
  // Lemon Squeezy allows 300 API calls a minute per key and the Worker shares the key, so the
  // copy paces itself and stops when Lemon Squeezy starts refusing instead of retrying against it.
  const receiptInterval = 3000;
  const stopCodes = ["provider_rate_limited", "provider_unreachable", "provider_unauthorized"];
  let failuresInARow = 0;
  let stopped = false;
  let after;
  do {
    const page = await request(
      "POST",
      `${path}/scan`,
      JSON.stringify({ after, include_sources: values.apply }),
      "application/json",
    );
    totals.checked += page.checked;
    totals.already_copied += page.already_copied;
    totals.missing += page.missing.length;
    totals.failed += page.failed.length;
    const storageFailures = page.failed.filter(({ code }) => code === "storage_error").length;
    failuresInARow += storageFailures;
    if (failuresInARow >= 3 || page.failed.some(({ code }) => stopCodes.includes(code))) {
      stopped = true;
    }
    if (values.apply && !stopped) {
      for (const { payment, source } of page.missing) {
        const started = Date.now();
        try {
          const pdf = source ? await loadReceipt(values.chrome, source) : Buffer.alloc(0);
          const result = await request(
            "PUT",
            `${path}/${encodeURIComponent(payment)}`,
            pdf,
            "application/pdf",
          );
          if (result.copied) totals.copied++;
          else totals.already_copied++;
          totals.missing--;
          failuresInARow = 0;
        } catch {
          totals.failed++;
          if (++failuresInARow >= 3) {
            stopped = true;
            break;
          }
        }
        await sleep(receiptInterval - (Date.now() - started));
      }
    }
    after = page.next_after;
  } while (after && !stopped);

  process.stdout.write(`${JSON.stringify({ dry_run: !values.apply, stopped, ...totals })}\n`);
  if (totals.failed > 0 || stopped) process.exitCode = 1;
}

main().catch(() => {
  process.stderr.write(
    "Receipt copy stopped. Check the Ownkey origin, admin key and connection. " +
      "Use --origin <url> --connection <id> and OWNKEY_API_KEY. Add --apply to write copies.\n",
  );
  process.exitCode = 1;
});
