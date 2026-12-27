import type { Line } from '@local-montage/shared';

const CLOSING = `["'”’»)\\]」』）]*$`;
const SENTENCE = new RegExp('[.!?…。！？]' + CLOSING);
const CLAUSE = new RegExp('[,;:—–、，；：]' + CLOSING);
const PAUSE = 0.45;
const MAX_SECONDS = 4;

/** The caption for words `from`..`to`, spaced as the author wrote it when the transcript matches the words. */
function wording(line: Line, separator: string) {
  const spoken = line.words.map((w) => w.word.replace(/\s+/g, ''));
  const positions = [...line.text.matchAll(/\S/g)].map((m) => m.index);
  const matches = spoken.join('') === line.text.replace(/\s+/g, '');
  const ends: number[] = [];
  for (const word of spoken) ends.push((ends.at(-1) ?? 0) + word.length);
  return (from: number, to: number) =>
    matches
      ? line.text.slice(positions[from ? ends[from - 1] : 0], positions[ends[to] - 1] + 1).replace(/\s+/g, ' ')
      : line.words
          .slice(from, to + 1)
          .map((w) => w.word)
          .join(separator);
}

/**
 * Split one recording into captions. Every possible break is scored for the whole line at once, so a
 * sentence or clause ending wins over filling the row, and no word is left alone at the end.
 */
export function captionLine(line: Line, start: number, locale: string) {
  const unspaced = /^(zh|ja|th|lo|km|my)([-_]|$)/i.test(locale);
  const limit = unspaced ? 20 : 42;
  const { words } = line;
  const text = wording(line, unspaced ? '' : ' ');
  const paused = (i: number) => i === words.length - 1 || words[i + 1].start - words[i].end > PAUSE;

  function cost(from: number, to: number) {
    const length = Array.from(text(from, to)).length;
    const seconds = words[to].end - words[from].start;
    if (from < to && (length > limit || seconds > MAX_SECONDS)) return Infinity;
    const complete = paused(to) || SENTENCE.test(words[to].word) || CLAUSE.test(words[to].word);
    let total = 0.5 + 0.8 * Math.max(0, 1 - length / limit) ** 2 + 1.5 * Math.max(0, 1 - seconds);
    for (let i = from; i < to; i++) {
      if (paused(i)) return Infinity;
      // Two whole sentences may share a caption. One and a piece of the next should not.
      if (SENTENCE.test(words[i].word)) total += complete ? 0.5 : 2.5;
    }
    if (!paused(to) && !SENTENCE.test(words[to].word)) total += CLAUSE.test(words[to].word) ? 0.3 : 2;
    return total;
  }

  // best[n]: cheapest way to caption the first n words, and where its last caption begins.
  const best = [{ total: 0, from: 0 }];
  for (let n = 1; n <= words.length; n++) {
    best[n] = { total: Infinity, from: n - 1 };
    for (let from = n - 1; from >= 0; from--) {
      const c = cost(from, n - 1);
      if (c === Infinity) break;
      const total = best[from].total + c;
      if (total < best[n].total) best[n] = { total, from };
    }
  }
  const captions: { line: string; text: string; start: number; end: number }[] = [];
  for (let n = words.length; n > 0; n = best[n].from) {
    const { from } = best[n];
    captions.unshift({
      line: line.id,
      text: text(from, n - 1),
      start: start + words[from].start,
      end: start + words[n - 1].end,
    });
  }
  return captions;
}
