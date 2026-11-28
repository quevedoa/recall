export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  const t = text.toLowerCase();
  if (!q) return 0;
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of q) {
    const idx = t.indexOf(ch, from);
    if (idx === -1) return null;
    score += 1;
    if (idx === prev + 1) score += 2;
    if (idx === 0 || /[\s\-_/.]/.test(t[idx - 1]!)) score += 3;
    prev = idx;
    from = idx + 1;
  }
  return score - (t.length - q.length) * 0.01;
}

export function fuzzyFilter<T>(query: string, items: T[], key: (item: T) => string, limit = 10): T[] {
  return items
    .map((item) => ({ item, score: fuzzyScore(query, key(item)) }))
    .filter((x): x is { item: T; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.item);
}
