const instructionEntities = { amp: "&", lt: "<", gt: ">" } as const;

export function instructionText(markdown: string): string {
  return markdown.replace(
    /&(amp|lt|gt);/g,
    (_, name: keyof typeof instructionEntities) => instructionEntities[name],
  );
}
