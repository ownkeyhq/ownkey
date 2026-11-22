import {
  accentColors as brandAccentColors,
  contrastRatio,
} from "../../../../packages/core/src/color.ts";

export function accentColors(primary: unknown) {
  const colors = brandAccentColors(primary);
  return colors === null
    ? null
    : {
        ...colors,
        dark: contrastRatio(colors.accent, "#0a0a0b") >= 3,
      };
}
