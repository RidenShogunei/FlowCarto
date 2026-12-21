const skipLine =
  /(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|secret|credential|connection.?string|authorization|postgres(?:ql)?:\/\/|BEGIN \w+ PRIVATE KEY|gh[pousr]_|sk-[a-zA-Z0-9_-]{12,}|\.env\b|https?:\/\/|[\w.-]+\.(?:com|internal)\b|\btoken\s*[:=])/i;
export const restrictedLine = (line: string) => skipLine.test(line);

// Identifiers such as lookup(key=...), auth tests and URLs are ordinary source.
// Screen credential literals, not whole files or change ranges.
export function credentialLiteral(line: string) {
  return /(?:\b(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|secret|credential|connection.?string|authorization|token)\b["']?\s*(?:={1,3}|:)\s*[furb]*["'][^"']+|bearer\s+[a-z0-9_.-]{8,}|-----BEGIN [\w ]*PRIVATE KEY|gh[pousr]_[a-z0-9]{12,}|sk-[a-z0-9_-]{12,}|:\/\/[^/\s:@]+:[^/\s@]+@)/i.test(
    line,
  );
}
