const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}(?=$|[^A-Za-z0-9._~+/=-])/gi, "$1 [redacted]"],
  [/([?&](?:key|api_key|apikey|access_token|token|secret)=)[^&#\s"'<>]+/gi, "$1[redacted]"],
  [/((?:authorization|x-api-key|x-goog-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|secret)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1[redacted]"],
  [/\b(?:ya29\.[\w.-]+|AIza[\w-]{35}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]+)\b/g, "[redacted]"],
];

export function redactSecrets(text: string): string {
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}
