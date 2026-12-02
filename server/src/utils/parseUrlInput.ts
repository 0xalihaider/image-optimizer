export interface ParsedUrlInput {
  valid: string[];
  duplicatesRemoved: number;
  invalid: string[];
}

export function parseUrlInput(input: string): ParsedUrlInput {
  let candidates: unknown[];

  try {
    const parsed: unknown = JSON.parse(input);
    candidates = Array.isArray(parsed) ? parsed : input.split(/\r?\n/);
  } catch {
    candidates = input.split(/\r?\n/);
  }

  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  let duplicatesRemoved = 0;

  for (const candidate of candidates) {
    const value = typeof candidate === "string"
      ? candidate.trim()
      : JSON.stringify(candidate);

    if (!value) {
      continue;
    }

    let url: URL;
    try {
      url = new URL(value);
    } catch {
      invalid.push(value);
      continue;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      invalid.push(value);
      continue;
    }

    if (seen.has(value)) {
      duplicatesRemoved += 1;
      continue;
    }

    seen.add(value);
    valid.push(value);
  }

  return { valid, duplicatesRemoved, invalid };
}
