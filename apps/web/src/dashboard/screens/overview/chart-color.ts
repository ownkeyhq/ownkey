import { useSyncExternalStore } from "react";
import { subscribeToTheme } from "../../theme.ts";

function background() {
  return getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
}

function luminance(hex: string) {
  const fullHex = hex.length === 4 ? hex.replace(/[\da-f]/gi, (digit) => digit.repeat(2)) : hex;
  const channels = [1, 3, 5].map((position) => {
    const channel = Number.parseInt(fullHex.slice(position, position + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

export function useChartColor(primary: string | undefined) {
  const bg = useSyncExternalStore(subscribeToTheme, background);
  if (!primary || !/^#[\da-f]{6}$/i.test(primary)) return "var(--chart)";
  const color = luminance(primary);
  const surface = luminance(bg);
  const contrast = (Math.max(color, surface) + 0.05) / (Math.min(color, surface) + 0.05);
  return contrast >= 3 ? primary : "var(--chart)";
}
