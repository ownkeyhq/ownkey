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
};

// Letters in filled circles and squares, which Unicode does not decompose: 🅐, 🅰.
const filled = /[\u{1f150}-\u{1f169}\u{1f170}-\u{1f189}]/gu;

/**
 * Whether a reader would take the name for Ownkey itself: "OwnKey", "Own-key Support", "ownkey.dev".
 * Names that only contain the letters, such as "Brown Keys", "OwnKeyboard" or "Bring Your Own Key",
 * are free.
 */
export function readsAsOwnkey(name: string): boolean {
  const latin = name
    .normalize("NFKD")
    .replace(filled, (letter) =>
      String.fromCharCode(97 + (((letter.codePointAt(0) ?? 0) - 0x1f150) % 32)),
    )
    .replace(/[\p{M}\p{Cf}]/gu, "");
  const wordsOf = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z]/gu, (letter) => lookalikes[letter] ?? letter)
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
