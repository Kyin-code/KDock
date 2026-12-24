import { compileTerm } from "./search-modes.js";

export function findMatches({lines,query,exact,word,regex,fuzzy}) {
  let match;
  try { match = compileTerm(query,{exact,word,regex,fuzzy}); }
  catch { return {error:"invalid"}; }
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    for (const [start,end] of match(lines[i])) {
      if (hits.length === 10000) return { hits, truncated:true };
      hits.push([i,start,end]);
    }
  }
  return {hits};
}
