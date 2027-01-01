// Finds a quotation in text that was drawn by someone else: a Zotero highlight's words in the full text
// shown here. Both come from the same PDF but were read by different programs, so case, spaces, hyphens,
// ligatures and punctuation are left out of the comparison. Pure, apart from the types.

const LETTER = /[\p{L}\p{N}]/u;
/** When the whole quotation is not there, its first words of this length are looked for, then its last. */
const PART = 48;
/** Fewer letters than this could be anywhere. */
const MIN = 6;

/** The letters and digits of `s`, and where in `s` each came from. */
export function lettersOf(s: string): { text: string; at: number[] } {
  let text = "";
  const at: number[] = [];
  let i = 0;
  for (const ch of s) {
    for (const c of ch.normalize("NFKD").toLowerCase())
      if (LETTER.test(c)) {
        text += c;
        // A letter outside the basic plane is two units long.
        for (let k = 0; k < c.length; k++) at.push(i);
      }
    i += ch.length;
  }
  return { text, at };
}

/** Every place in `text` that holds the quotation, as [from, to) offsets of it; those of a part when the whole is nowhere. */
export function passagesIn(text: string, quote: string): Array<{ from: number; to: number }> {
  const q = lettersOf(quote).text;
  if (q.length < MIN) return [];
  const { text: hay, at } = lettersOf(text);
  const all = (needle: string) => {
    const out: Array<{ from: number; to: number }> = [];
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push({ from: at[i], to: at[i + needle.length - 1] + 1 });
    return out;
  };
  const whole = all(q);
  if (whole.length || q.length <= PART) return whole;
  const start = all(q.slice(0, PART));
  return start.length ? start : all(q.slice(-PART));
}
