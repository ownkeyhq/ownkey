export function formatBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  const index = bytes < 1024 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  return `${(bytes / 1024 ** index).toLocaleString("en", { maximumFractionDigits: 1 })} ${units[index]}`;
}
