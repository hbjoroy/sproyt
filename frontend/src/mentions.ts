/** Who a draft addresses, read the way the server reads the sent message (`src/domain/mention.rs`).
 * Both answer to the cases in `tests/fixtures/mentions.json`. */
const handle = /^[\p{Alphabetic}\p{N}_.-]*/u;
const wordCharacter = /[\p{Alphabetic}\p{N}]/u;

/** Whether the `@` belongs to what stands before it: an address, a path or a piece of code. */
function joined(before: string): boolean {
  if (before.includes("://")) return true;
  const last = [...before].at(-1);
  if (last === undefined) return false;
  if (last === "@" || last === "`") return true;
  if (last === "/") return !before.includes("@");
  // "_@kari_" is emphasis, "ola_@kari" is one word.
  return wordCharacter.test("_-.".includes(last) ? before : last);
}

export function mentionedHandles(text: string): ReadonlySet<string> {
  const handles = new Set<string>();
  for (const word of text.split(/\s+/u)) {
    if (word.startsWith("@")) handles.add(word.replace(/[^\p{Alphabetic}\p{N}_.-]/gu, "").toLowerCase());
    for (let at = word.indexOf("@"); at >= 0; at = word.indexOf("@", at + 1)) {
      const tail = word.slice(at + 1);
      let name = handle.exec(tail)![0];
      if (joined(word.slice(0, at)) || tail[name.length] === "@") continue;
      // A handle can itself end in one of these, so a closing full stop leaves both readings.
      for (;; name = name.slice(0, -1)) { handles.add(name.toLowerCase()); if (!/[-_.]$/u.test(name)) break; }
    }
  }
  handles.delete("");
  return handles;
}
