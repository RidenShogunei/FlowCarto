const skipLine =
  /(?:password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|secret|credential|connection.?string|authorization|postgres(?:ql)?:\/\/|BEGIN \w+ PRIVATE KEY|gh[pousr]_|sk-[a-zA-Z0-9_-]{12,}|\.env\b|https?:\/\/|[\w.-]+\.(?:com|internal)\b|\btoken\s*[:=])/i;
export const restrictedLine = (line: string) => skipLine.test(line);
