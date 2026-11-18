export function readConfig(): Record<string, unknown> {
  const text = document.getElementById("ownkey-config")?.textContent ?? "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) return parsed as Record<string, unknown>;
  } catch {}
  return {};
}
