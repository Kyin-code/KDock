// All offsets are UTF-16 half-open ranges, matching DOM Range and textarea selections.
const edge = /[\p{L}\p{M}\p{N}_]/u;
const fold = (s, exact) => exact ? s : s.toLowerCase();

export function searchOptions(event = {}) {
  return {exact:!!event.exact,word:!!event.word,fuzzy:!!event.fuzzy && !event.regex,regex:!!event.regex};
}

export function searchTerms(query, options = {}) {
  if (options.regex || options.fuzzy) return query ? [query] : [];
  return [...query.matchAll(/"([^"]+)"|[^\s"]+/gu)]
    .map(m => fold((m[1] || m[0]).trim(),options.exact)).filter(Boolean);
}

// Preserve the original expression for the native matcher. Only literal
// queries have a meaningful split into individual terms.
export function historyQuery(query,terms,offset,options) {
  const {exact:caseSensitive,word:wholeWord,fuzzy,regex} = searchOptions(options);
  if (!caseSensitive && !wholeWord && !fuzzy && !regex) return {terms,offset};
  const args = {terms,offset,caseSensitive,wholeWord,fuzzy,regex};
  if (regex || fuzzy) args.query = query;
  return args;
}

// A single forward scan, without building a backtracking wildcard expression.
function* fuzzyRanges(text, needle, {exact,word}) {
  let next = 0, from = 0, offset = 0, prior = "";
  for (const char of text) {
    const end = offset + char.length;
    if (fold(char,exact) === needle[next] && (next || !word || !edge.test(prior))) {
      if (!next) from = offset;
      if (next + 1 === needle.length) {
        if (!word || end === text.length || !edge.test(String.fromCodePoint(text.codePointAt(end)))) {
          yield [from,end];
          next = 0;
        }
      } else next++;
    }
    prior = char;
    offset = end;
  }
}

// Regex matching is confined to the application's interruptible page-search worker.
export function compileTerm(term, options = {}) {
  if (!term) return function* () {};
  if (options.fuzzy && !options.regex) {
    const needle = Array.from(term,ch => fold(ch,options.exact));
    return text => fuzzyRanges(text,needle,options);
  }
  const literal = term.replace(/[.*+?^$()|[\]{}\\]/g,"\\$&");
  const raw = options.regex ? term : literal;
  const pattern = options.word ? "(?<!" + edge.source + ")(?:" + raw + ")(?!" + edge.source + ")" : raw;
  const re = new RegExp(pattern,options.exact ? "gmu" : "gimu");
  return function* (text) {
    for (const hit of text.matchAll(re)) if (hit[0].length) yield [hit.index,hit.index + hit[0].length];
  };
}

export function mergeRanges(ranges, length) {
  const sorted = ranges.filter(pair => Array.isArray(pair) && Number.isSafeInteger(pair[0])
    && Number.isSafeInteger(pair[1]) && pair[0] >= 0 && pair[0] < pair[1] && pair[1] <= length)
    .sort((a,b) => a[0] - b[0]);
  const result = [];
  for (const [start,end] of sorted) {
    const last = result.at(-1);
    if (last && last[1] > start) last[1] = Math.max(last[1],end);
    else result.push([start,end]);
  }
  return result;
}

// Slice by UTF-16 offsets without leaving half of a supplementary code point.
export function excerptBounds(text,start,end) {
  const split = i => i > 0 && i < text.length && text.codePointAt(i - 1) > 0xffff;
  start = Math.max(0,start);
  end = Math.min(text.length,end);
  return [start - Number(split(start)),end + Number(split(end))];
}

export function matchCatalog({entries,terms,options}) {
  let matchers;
  try { matchers = terms.map(term => compileTerm(term,options)); }
  catch { return {error:"invalid"}; }
  const results = [];
  function rangesFor(text) {
    const spans = [];
    for (const matcher of matchers) {
      let count = 0;
      for (const pair of matcher(text)) {
        spans.push(pair);
        if (++count === 32) break;
      }
    }
    return mergeRanges(spans,text.length);
  }
  entries.forEach(({text,label,summary,source},i) => {
    const matches = matchers.map(fn => fn(text).next().value);
    if (!matches.every(Boolean)) return;
    const first = Math.min(...matches.map(m=>m[0]));
    let spans = rangesFor(label);
    const sourceRanges = rangesFor(source || "");
    const summaryRanges = summary && !spans.length ? rangesFor(summary) : null;
    if (summaryRanges?.length) { label = summary; spans = summaryRanges; }
    if (!spans.length && !sourceRanges.length) { label = text; spans = rangesFor(text); }
    const left = Math.max(0,(spans[0]?.[0] || 0)-42);
    const [start,end] = excerptBounds(label,left,left+240);
    const excerpt = (start ? "…" : "") + label.slice(start,end) + (end < label.length ? "…" : "");
    const shift = start - Number(start > 0);
    const ranges = spans.filter(([a,b])=>a<end && b>start).map(([a,b])=>[Math.max(start,a)-shift, Math.min(end,b)-shift]);
    results.push({i,label:excerpt,ranges,sourceRanges,rank:first,
      literals:matches.map(([a,b])=>text.slice(...excerptBounds(text,a,Math.min(b,a+240))))});
  });
  return {results};
}

// Batch find/replace shares one set of half-open source offsets. The line
// scope intentionally isolates each row, including lookarounds and ^/$.
export function batchSearch({text, query, scope, start, end, word, fuzzy, regex, replacement, only}) {
  const hits = [];
  if (!query) return {hits};
  if (scope === "sel" && !(end > start)) return {error:"selection",hits};
  let pattern = regex ? query : query.replace(/[.*+?^$()|[\]{}\\]/g,"\\$&");
  if (fuzzy && !regex) pattern = pattern.replace(/\s+/gu,"\\s+");
  if (word) pattern = "(?<!" + edge.source + ")(?:" + pattern + ")(?!" + edge.source + ")";
  const flags = fuzzy && !regex ? "iu" : "u";
  let re, one;
  try {
    re = new RegExp(pattern,"g" + flags);
    one = new RegExp(pattern,"y" + flags);
  } catch { return {error:"invalid",hits}; }
  let changed = 0;
  function scan(part, offset) {
    for (const match of part.matchAll(re)) {
      const from = offset + match.index;
      hits.push({start:from,end:from + match[0].length});
      if (hits.length > 10000) throw new RangeError();
    }
    if (replacement === undefined) return part;
    const replace = regex ? replacement : () => replacement;
    if (only != null) {
      if (only < offset || only > offset + part.length) return part;
      one.lastIndex = only - offset;
      if (!one.test(part)) return part;
      one.lastIndex = only - offset;
      changed++;
      return part.replace(one,replace);
    }
    changed = hits.length;
    return part.replace(re,replace);
  }
  let output;
  try {
    if (scope === "sel") output = text.slice(0,start) + scan(text.slice(start,end),start) + text.slice(end);
    else if (scope === "line") {
      let offset = 0;
      output = text.split("\n").map(part => {
        const row = scan(part,offset);
        offset += part.length + 1;
        return row;
      }).join("\n");
    } else output = scan(text,0);
  } catch { return {error:"limit",hits:[]}; }
  return replacement === undefined ? {hits} : {hits,output,changed};
}

export function nextBatchHit(hits, start, end, direction, current = -1) {
  if (!hits.length) return -1;
  if (hits[current]?.start === start && hits[current].end === end) {
    return (current + direction + hits.length) % hits.length;
  }
  const i = direction > 0 ? hits.findIndex(hit=>hit.start >= end) : hits.findLastIndex(hit=>hit.end <= start);
  return i >= 0 ? i : direction > 0 ? 0 : hits.length - 1;
}
