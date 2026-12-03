import { estimateTokens } from "./ai";

export type ParsedDoc = { code: string; title: string; body: string };
export type Chunk = { index: number; heading: string; content: string; tokens: number };

/** Parse the small YAML-ish front matter used by the sample documents. */
export function parseDoc(raw: string): ParsedDoc {
  const match = raw.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error("document is missing front matter");
  const meta = Object.fromEntries(
    match[1].split("\n").map((line) => {
      const i = line.indexOf(":");
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    })
  );
  if (!meta.code || !meta.title) throw new Error("front matter needs code and title");
  return { code: meta.code, title: meta.title, body: match[2].trim() };
}

/**
 * Structure-aware chunking:
 *  1. split on "## " section headings — SOP sections are natural semantic units;
 *  2. sections longer than `maxTokens` are split on paragraph / list boundaries,
 *     carrying the last paragraph over as overlap so a rule is never cut from its context;
 *  3. every chunk is prefixed with "<code> <title> › <section>" so the embedding
 *     (and the LLM) knows which document a stray paragraph belongs to.
 */
export function chunkDoc(doc: ParsedDoc, maxTokens = 350): Chunk[] {
  const sections: { heading: string; text: string }[] = [];
  let current = { heading: "Introduction", text: "" };
  for (const line of doc.body.split("\n")) {
    if (line.startsWith("# ")) continue; // document title, already in the prefix
    if (line.startsWith("## ")) {
      if (current.text.trim()) sections.push(current);
      current = { heading: line.slice(3).trim(), text: "" };
    } else {
      current.text += line + "\n";
    }
  }
  if (current.text.trim()) sections.push(current);

  const chunks: Chunk[] = [];
  for (const section of sections) {
    const prefix = `${doc.code} ${doc.title} › ${section.heading}\n\n`;
    const paragraphs = section.text.trim().split(/\n\s*\n/);
    let buffer: string[] = [];
    const flush = () => {
      if (!buffer.length) return;
      const content = prefix + buffer.join("\n\n");
      chunks.push({ index: chunks.length, heading: section.heading, content, tokens: estimateTokens(content) });
    };
    for (const para of paragraphs) {
      const next = [...buffer, para];
      if (buffer.length && estimateTokens(prefix + next.join("\n\n")) > maxTokens) {
        flush();
        buffer = [buffer[buffer.length - 1], para]; // one-paragraph overlap
      } else {
        buffer = next;
      }
    }
    flush();
  }
  return chunks;
}
