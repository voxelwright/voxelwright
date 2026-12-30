// @ts-nocheck
/** Notes that hold every word of the query, the ones with it in the title first. */
export function search(all, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return all;
  const rank = (note) => {
    let sum = 0;
    for (const word of words) {
      const at = [note.title, note.tags.join(" "), note.summary, note.text].findIndex((field) => field.toLowerCase().includes(word));
      if (at < 0) return Infinity;
      sum += at;
    }
    return sum;
  };
  return all.map((note) => [rank(note), note]).filter(([r]) => r < Infinity).sort((a: number[], b: number[]) => a[0] - b[0]).map(([, note]) => note);
}
