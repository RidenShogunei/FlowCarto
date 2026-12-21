// Extract visible JSON string values, even if the last value has not closed yet.
// This parser never returns protocol keys, evidence IDs or provider reasoning.
export function previewFields(source: string, keys: ReadonlySet<string>): string {
  const fields: string[] = [];
  const strings = /"((?:[^"\\\u0000-\u001f]|\\(?:["\\\/bfnrt]|u[0-9a-fA-F]{4}))*)"?/g;
  for (let part = strings.exec(source); part; part = strings.exec(source)) {
    const separator = /^\s*:\s*/.exec(source.slice(strings.lastIndex));
    if (!separator || part[0].length !== part[1].length + 2 || !keys.has(part[1])) continue;
    const start = strings.lastIndex + separator[0].length;
    if (source[start] !== '"') continue;
    strings.lastIndex = start;
    const value = strings.exec(source);
    if (!value) break;
    try {
      let text = JSON.parse('"' + value[1] + '"') as string;
      if (value[0].length === value[1].length + 1 && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
      if (text.trim()) fields.push(text);
    } catch {
      // Wait for the rest of a split escape or string value.
    }
  }
  return fields.join("\n\n");
}
