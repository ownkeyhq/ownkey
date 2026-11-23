const api = "https://api.ownkey.dev";
const names = ["prepareUpload", "confirmUpload", "cancelUpload", "publish"];

async function verify() {
  const page = await fetch("https://app.ownkey.dev/signin", { signal: AbortSignal.timeout(15000) });
  if (!page.ok) return false;
  const config = /<script id="ownkey-config" type="application\/json">([^<]*)<\/script>/.exec(
    await page.text(),
  )?.[1];
  if (!config || JSON.parse(config).direct_upload_enabled !== true) return false;

  const response = await fetch(`${api}/openapi.json`, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) return false;
  const spec = await response.json();
  for (const [index, path] of [
    "prepare-upload",
    "confirm-upload",
    "cancel-upload",
    "publish",
  ].entries()) {
    const operation = spec.paths?.[`/v1/releases/{release}/${path}`]?.post;
    if (operation?.operationId !== `releases.${names[index]}`) return false;
    if (!operation.requestBody?.content?.["application/json"]) return false;
  }
  const key = process.env.OWNKEY_DIRECT_ACCEPT_KEY;
  if (!key) return false;
  const mcp = await fetch(`${api}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    signal: AbortSignal.timeout(15000),
  });
  if (!mcp.ok) return false;
  const result = await mcp.json();
  return names.every((name) =>
    result.result?.tools?.some(
      (tool) => tool.name === `releases_${name}` && !tool.inputSchema?.properties?.content_base64,
    ),
  );
}

const passed = await verify().catch(() => false);
process.stdout.write(passed ? "PASS\n" : "FAIL\n");
process.exitCode = passed ? 0 : 1;
