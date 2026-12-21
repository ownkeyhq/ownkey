import { createCn } from "cn/config";

// Tailwind CSS v4 keeps an earlier `leading-*` after a font size without a `/line-height`
// modifier; cn's default still drops it, the Tailwind CSS v3 rule.
export const cn = createCn({
  override: { conflictingClassGroups: { "font-size": [] } },
});
