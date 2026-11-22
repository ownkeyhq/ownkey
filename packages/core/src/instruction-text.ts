const instructionEntities = { amp: "&", lt: "<", gt: ">" } as const;

export function followsLegacyNetworkPathPrefix(text: string): boolean {
  return /^[^\s\\]+\\(?!\\)/.test(text);
}

export function instructionText(markdown: string): string {
  return markdown
    .replace(
      /&(amp|lt|gt);/g,
      (_, name: keyof typeof instructionEntities) => instructionEntities[name],
    )
    .replace(/\\([\\`*_[\]~])/g, (escaped, character: string, offset: number, source: string) =>
      character === "\\" && followsLegacyNetworkPathPrefix(source.slice(offset + escaped.length))
        ? escaped
        : character,
    );
}
