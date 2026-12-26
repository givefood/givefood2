// Which items on a food bank's list are new since its previous one, for the
// need notification email.
//
// Food banks reword their lists all the time ("Jam / Spreads" becomes "Jam
// and Spreads", "Canned Potatoes" becomes "Tins of Potatoes"), so comparing
// the text exactly would call most of a barely changed list new. Two items
// match when at least SAME_ITEM_OVERLAP of their combined words are shared,
// after dropping case, plurals, bracketed notes, sizes and joining words. It
// is a word match, so it will sometimes be wrong in either direction.

const SAME_ITEM_OVERLAP = 0.6;

const IGNORED_WORDS = new Set(["and", "or", "of", "the", "for", "in", "a", "any", "etc", "eg", "g", "ml", "kg", "l", "size", "small", "large", "x"]);

function itemWords(item: string): Set<string> {
  const text = item
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\buht\b|\blonglife\b/g, "long life")
    .replace(/\b(?:tins?|cans?|canned) (?:of )?/g, "tinned ");
  const words = new Set<string>();
  for (const word of text.split(/[^a-z0-9]+/)) {
    if (!word || IGNORED_WORDS.has(word)) continue;
    words.add(
      word
        .replace(/ies$/, "y")
        .replace(/(sh|ch|x|s)es$/, "$1")
        .replace(/([^s])s$/, "$1"),
    );
  }
  return words;
}

export function isSameItem(a: string, b: string): boolean {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  const wordsA = itemWords(a);
  const wordsB = itemWords(b);
  const shared = [...wordsA].filter((word) => wordsB.has(word)).length;
  const total = wordsA.size + wordsB.size - shared;
  return total > 0 && shared / total >= SAME_ITEM_OVERLAP;
}

/** The items of `current` that match nothing in `previous`, in list order. */
export function newItems(current: string[], previous: string[]): string[] {
  return current.filter((item) => !previous.some((old) => isSameItem(item, old)));
}
