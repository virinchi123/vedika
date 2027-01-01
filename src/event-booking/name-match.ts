// In this order, because some work on what an earlier one leaves.
const spellings: ReadonlyArray<readonly [string, string]> = [
  ["sh", "s"],
  ["x", "ks"],
  ["ph", "f"],
  ["th", "t"],
  ["dh", "d"],
  ["bh", "b"],
  ["kh", "k"],
  ["gh", "g"],
  ["ch", "c"],
  ["w", "v"],
  ["z", "j"],
  ["aa", "a"],
  ["ee", "i"],
  ["oo", "u"],
  ["y", "i"],
];

const minimumPartLength = 3;
const noMatch = Infinity;

const splitWords = (text: string): string[] =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    // An emoji can leave a mark behind.
    .filter((word) => /[\p{L}\p{N}]/u.test(word));

/** One spelling for those that sound the same, such as "laxmi" and "lakshmi". */
const respell = (text: string): string =>
  spellings.reduce((result, [from, to]) => result.replaceAll(from, to), text).replace(/(\p{L})\1+/gu, "$1");

const fold = (text: string) => {
  const words = splitWords(text);

  return {
    words: words.map(respell),
    // As typed, because "k h" are two initials and not another spelling of "k".
    joinedFromEachWord: words.map((_, index) => words.slice(index).join("")),
    // Joined before it is respelt, so that "Ram Mohan" is the same as "Rammohan".
    withoutSpaces: respell(words.join("")),
  };
};

const hasPart = (text: string, part: string): boolean => part.length >= minimumPartLength && text.includes(part);

type FoldedText = ReturnType<typeof fold>;

/** Whether the two match without their spaces. Fewer than three letters match only where a word of the name begins. */
const isJoinedMatch = (wanted: FoldedText, found: FoldedText): boolean => {
  const [joinedQuery = ""] = wanted.joinedFromEachWord;

  return (
    hasPart(found.withoutSpaces, wanted.withoutSpaces) ||
    found.joinedFromEachWord.some((joined) => joined.startsWith(joinedQuery))
  );
};

/** Whether this many edits make the two equal: a letter inserted, dropped or changed, or two neighbours swapped. */
const isWithinEdits = (left: string, right: string, edits: number): boolean => {
  if (left === right) {
    return true;
  }

  if (edits === 0 || Math.abs(left.length - right.length) > edits) {
    return false;
  }

  let start = 0;

  while (start < left.length && left[start] === right[start]) {
    start += 1;
  }

  const isRestWithin = (leftCount: number, rightCount: number) =>
    isWithinEdits(left.slice(start + leftCount), right.slice(start + rightCount), edits - 1);
  const areSwapped = left[start] === right[start + 1] && left[start + 1] === right[start];

  return isRestWithin(1, 1) || isRestWithin(1, 0) || isRestWithin(0, 1) || (areSwapped && isRestWithin(2, 2));
};

const getAllowedEdits = ({ length }: string): number => {
  if (length < 4) {
    return 0;
  }

  return length < 8 ? 1 : 2;
};

const scoreWord = (queryWord: string, nameWord: string): number => {
  if (nameWord === queryWord) {
    return 0;
  }

  if (nameWord.startsWith(queryWord)) {
    return 1;
  }

  if (hasPart(nameWord, queryWord)) {
    return 2;
  }

  const edits = getAllowedEdits(queryWord);
  const beginning = nameWord.slice(0, queryWord.length);

  return isWithinEdits(queryWord, nameWord, edits) || isWithinEdits(queryWord, beginning, edits) ? 3 : noMatch;
};

export const hasLetterOrDigit = (text: string): boolean => splitWords(text).length > 0;

/** How well a name fits what was typed: 0 is best, null is no match. */
export const nameScore = (query: string, name: string): number | null => {
  const wanted = fold(query);
  const found = fold(name);

  if (wanted.words.length === 0) {
    return null;
  }

  const byWords = wanted.words
    .map((queryWord) => Math.min(noMatch, ...found.words.map((nameWord) => scoreWord(queryWord, nameWord))))
    .reduce((sum, score) => sum + score, 0);
  const asOnePart = isJoinedMatch(wanted, found) ? 2 * wanted.words.length : noMatch;
  const score = Math.min(byWords, asOnePart);

  return score === noMatch ? null : score;
};
