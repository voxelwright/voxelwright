/** A note as notes.json has it (generator/rack.ts `notesJson`). */
export interface Note {
  title: string;
  url: string;
  summary: string;
  tags: string[];
  /** As a card shows it: "Dec 5, 2026". */
  date: string;
  /** How long it takes to read. */
  minutes: number;
  /** Every word of it, without its Markdown. */
  text: string;
}

/** Notes that hold every word of the query, the ones with it in the title first. */
export function search(all: Note[], query: string): Note[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return all;
  const rank = (note: Note) => {
    let sum = 0;
    for (const word of words) {
      const at = [note.title, note.tags.join(" "), note.summary, note.text].findIndex((field) => field.toLowerCase().includes(word));
      if (at < 0) return Infinity;
      sum += at;
    }
    return sum;
  };
  return all.map((note): [rank: number, note: Note] => [rank(note), note]).filter(([r]) => r < Infinity).sort((a, b) => a[0] - b[0]).map(([, note]) => note);
}
