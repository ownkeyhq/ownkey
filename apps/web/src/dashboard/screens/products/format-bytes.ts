export function formatBytes(bytes: number, base: 1000 | 1024 = 1024) {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let index = bytes < base ? 0 : units.findLastIndex((_, position) => bytes >= base ** position);
  if (index < units.length - 1 && Math.round((bytes / base ** index) * 10) / 10 >= base) index += 1;
  return `${(bytes / base ** index).toLocaleString("en", { maximumFractionDigits: 1 })} ${units[index]}`;
}

export function formatReleaseSize(bytes: number) {
  return formatBytes(bytes, bytes >= 100_000_000 ? 1000 : 1024);
}
