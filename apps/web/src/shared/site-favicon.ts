export function siteFaviconPath(site: string): string | null {
  const value = site.trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.replace(/\.$/, "");
    return host.includes(".") ? `/app/site-icon/${encodeURIComponent(host)}` : null;
  } catch {
    return null;
  }
}
