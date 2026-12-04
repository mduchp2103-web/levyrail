/**
 * True when some JSON object of `text` repeats a key (compared after JSON unescaping). `JSON.parse`
 * keeps the last of two equal keys, so only the raw text still shows it (docs/api-spec-v1.md §4.1:
 * the propose route answers `422 invalid_payload`). `text` must already be valid JSON.
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "{") stack.push(new Set());
    else if (ch === "[") stack.push(null);
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top !== undefined && top !== null) {
        let k = j + 1;
        while (text[k] === " " || text[k] === "\n" || text[k] === "\r" || text[k] === "\t") k++;
        if (text[k] === ":") {
          const name = JSON.parse(text.slice(i, j + 1)) as string;
          if (top.has(name)) return true;
          top.add(name);
        }
      }
      i = j;
    }
    i++;
  }
  return false;
}
