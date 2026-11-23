export function formatBytes(bytes: number, base: 1000 | 1024 = 1024) {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  const index = bytes < base ? 0 : units.findLastIndex((_, position) => bytes >= base ** position);
  return `${(bytes / base ** index).toLocaleString("en", { maximumFractionDigits: 1 })} ${units[index]}`;
}

export function formatReleaseSize(bytes: number) {
  return formatBytes(bytes, bytes >= 1_000_000_000 ? 1000 : 1024);
}
