// Letters of other alphabets and digits that read as the Latin ones in the name.
const lookalikes: Record<string, string> = {
  "0": "o",
  о: "o",
  ο: "o",
  ԝ: "w",
  ѡ: "w",
  ω: "w",
  п: "n",
  η: "n",
  к: "k",
  κ: "k",
  "3": "e",
  е: "e",
  є: "e",
  ε: "e",
  у: "y",
  ү: "y",
  γ: "y",
};

/**
 * Whether a reader would take the name for Ownkey itself: "OwnKey", "Own-key Support", "ownkey.dev".
 * Names that only contain the letters, such as "Brown Keys" or "Own Keyboard", are free.
 */
export function readsAsOwnkey(name: string): boolean {
  const words = name
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z]/gu, (letter) => lookalikes[letter] ?? letter)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word, start) => {
    if (word.startsWith("ownkey")) return true;
    let joined = "";
    for (const next of words.slice(start)) {
      joined += next;
      if (joined.length >= "ownkey".length) break;
    }
    return joined === "ownkey";
  });
}
