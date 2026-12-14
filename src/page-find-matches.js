export function findMatches({ lines, query, exact, word, regex }) {
  const literal = query.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const pattern = regex ? query : literal;
  const edge = "[\\p{L}\\p{M}\\p{N}_]";
  let re;
  try {
    re = new RegExp(word ? "(?<!" + edge + ")(?:" + pattern + ")(?!" + edge + ")" : pattern,
      exact ? "gmu" : "gimu");
  } catch {
    return { error: "invalid" };
  }
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(re)) {
      if (!match[0].length) continue;
      if (hits.length === 10000) {
        return { hits, truncated: true };
      }
      hits.push([i, match.index, match.index + match[0].length]);
    }
  }
  return { hits };
}
