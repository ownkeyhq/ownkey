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
  // Capital Upsilon and Nu look like Y and N.
  υ: "y",
  ν: "n",
  ø: "o",
  ᴏ: "o",
  ᴡ: "w",
  ɴ: "n",
  ĸ: "k",
  ᴋ: "k",
  ᴇ: "e",
  ʏ: "y",
  ƙ: "k",
  ɇ: "e",
  ɏ: "y",
  // Armenian, Coptic, Cherokee and Lisu.
  օ: "o",
  ⲟ: "o",
  ꮃ: "w",
  ꮶ: "k",
  ꓳ: "o",
  ꓪ: "w",
  ꓠ: "n",
  ꓗ: "k",
  ꓰ: "e",
  ꓬ: "y",
};

// Letters in filled circles, squares and flags, which Unicode does not decompose: 🅐, 🅰, 🇦.
const filled = /[\u{1f150}-\u{1f169}\u{1f170}-\u{1f189}\u{1f1e6}-\u{1f1ff}]/gu;

/**
 * Whether a reader would take the name for Ownkey itself: "OwnKey", "Own-key Support", "ownkey.dev".
 * Names that only contain the letters, such as "Brown Keys", "OwnKeyboard" or "Bring Your Own Key",
 * are free.
 */
export function readsAsOwnkey(name: string): boolean {
  const latin = name
    .normalize("NFKD")
    .replace(filled, (letter) => {
      const code = letter.codePointAt(0) ?? 0;
      // The letters of a flag stay apart from the word after it.
      if (code >= 0x1f1e6) return ` ${String.fromCharCode(97 + code - 0x1f1e6)} `;
      return String.fromCharCode(97 + ((code - 0x1f150) % 32));
    })
    .replace(/[\p{M}\p{Cf}]/gu, "");
  const wordsOf = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z]/gu, (letter) => lookalikes[letter] ?? letter)
      .replaceAll("vv", "w")
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const words = wordsOf(latin.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
  return (
    [...wordsOf(latin), ...words].some((word) => /^ownkey(?!board)/.test(word)) ||
    words.some((_, start) => {
      if (/^(your|my|our|their|its)$/.test(words[start - 1] ?? "")) return false;
      let joined = "";
      for (const next of words.slice(start)) {
        joined += next;
        if (joined.length >= "ownkey".length) break;
      }
      return /^ownkey\d*$/.test(joined);
    })
  );
}
