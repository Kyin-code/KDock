//! All offsets inside the matcher refer to original UTF-8 bytes. Only the
//! final, bounded excerpt is converted to the WebView's UTF-16 coordinates.
use regex::{Regex, RegexBuilder};
use std::ops::Range;
use std::sync::LazyLock;

const EXCERPT: usize = 240;
const BEFORE: usize = 52;
const MAX_RANGES: usize = 120;
const WORD: &str = r"\p{L}\p{N}\p{M}_";

#[derive(Default, Clone, Copy)]
pub(super) struct Options {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub fuzzy: bool,
    pub regex: bool,
}

enum Term {
    Pattern(Regex),
    Whole { first: Regex, following: Regex },
    Fuzzy(Vec<char>),
}

pub(super) struct Query {
    terms: Vec<Term>,
    options: Options,
}

#[derive(Debug)]
pub(super) struct Excerpt {
    pub snippet: String,
    pub ranges: Vec<[usize; 2]>,
    pub truncated: bool,
}

fn word(c: char) -> bool {
    static CLASS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(&format!("[{WORD}]")).expect("Unicode word class"));
    CLASS.is_match(c.encode_utf8(&mut [0; 4]))
}

fn pattern(source: &str, case_sensitive: bool) -> Result<Regex, String> {
    // No unbounded backtracking. Cap parser depth, expanded NFA and DFA cache
    // independently, including patterns with very large counted repetitions.
    RegexBuilder::new(source)
        .case_insensitive(!case_sensitive)
        .nest_limit(64)
        .size_limit(1024 * 1024)
        .dfa_size_limit(1024 * 1024)
        .build()
        .map_err(|e| format!("Invalid regular expression / 正则表达式无效或过于复杂：{e}"))
}

impl Query {
    pub(super) fn new(terms: &[String], options: Options) -> Result<Self, String> {
        if terms.is_empty()
            || terms.len() > 32
            || terms.iter().any(|s| s.is_empty() || s.len() > 1024)
        {
            return Err("Invalid search terms".into());
        }
        if options.fuzzy && options.regex {
            return Err(
                "Fuzzy and regex modes are mutually exclusive / 模糊和正则不能同时启用".into(),
            );
        }
        let mut compiled = Vec::with_capacity(terms.len());
        for raw in terms {
            if options.fuzzy {
                compiled.push(Term::Fuzzy(raw.chars().collect()));
                continue;
            }
            let source = if options.regex {
                raw.clone()
            } else {
                regex::escape(raw)
            };
            if options.whole_word {
                // Match the surrounding boundary as part of the expression
                // so a shorter alternative cannot hide a valid longer one.
                if options.regex {
                    pattern(&source, options.case_sensitive)?;
                }
                // A continuation must consume a boundary scalar, even if
                // looking back one character places us at byte zero again.
                let body = format!(r"({source})(?:\z|[^{WORD}])");
                compiled.push(Term::Whole {
                    first: pattern(&format!(r"(?:\A|[^{WORD}]){body}"), options.case_sensitive)?,
                    following: pattern(&format!("[^{WORD}]{body}"), options.case_sensitive)?,
                });
            } else {
                compiled.push(Term::Pattern(pattern(&source, options.case_sensitive)?));
            }
        }
        Ok(Self {
            terms: compiled,
            options,
        })
    }

    pub(super) fn excerpt(&self, text: &str, stopped: impl Fn() -> bool) -> Option<Excerpt> {
        let mut hits = Vec::new();
        let mut more = Vec::new();
        let mut first_empty = None;
        let mut truncated = false;
        // Establish that *all* terms match before spending work on optional
        // highlights. Each required term always gets its first hit.
        for term in &self.terms {
            if stopped() {
                return None;
            }
            let first = term.find(text, 0, self.options, &stopped)?;
            if !matches!(term, Term::Fuzzy(_)) {
                more.push((term, advance(text, &first[0])));
            }
            if first[0].is_empty() {
                first_empty.get_or_insert(first[0].clone());
            } else {
                hits.extend(first);
            }
        }
        // Bound both the number of rescans and the size of the rescanned
        // input. The first match above still searches the complete message.
        for (term, mut from) in more {
            while from < text.len() {
                if stopped() {
                    return None;
                }
                if text.len() > 16 * 1024 || hits.len() >= MAX_RANGES {
                    truncated = true;
                    break;
                }
                let Some(next) = term.find(text, from, self.options, &stopped) else {
                    break;
                };
                let cursor = advance(text, &next[0]);
                if next[0].start < from || cursor <= from {
                    break;
                }
                from = cursor;
                // Empty hits prove a match but cannot paint a glyph. Do not
                // spend an excerpt slot or anchor the preview on them.
                if !next[0].is_empty() {
                    hits.extend(next);
                }
            }
        }
        if stopped() {
            return None;
        }
        if hits.is_empty() {
            hits.push(first_empty?);
            truncated |= text.chars().nth(EXCERPT).is_some();
        }
        Some(excerpt(text, hits, truncated))
    }
}

// A zero-width match consumes no bytes. Move by one Unicode scalar so the
// next search neither repeats forever nor starts inside a UTF-8 sequence.
fn advance(text: &str, hit: &Range<usize>) -> usize {
    if hit.is_empty() {
        hit.end + text[hit.end..].chars().next().map_or(0, char::len_utf8)
    } else {
        hit.end
    }
}

impl Term {
    fn find(
        &self,
        text: &str,
        from: usize,
        opts: Options,
        stopped: &impl Fn() -> bool,
    ) -> Option<Vec<Range<usize>>> {
        let m = match self {
            Self::Pattern(re) => re.find_at(text, from)?,
            Self::Whole { first, following } => {
                if from == 0 {
                    first.captures(text)?.get(1)?
                } else {
                    // Share the preceding delimiter without splitting UTF-8.
                    // Keep the original haystack so ^ and $ retain context.
                    let (left, _) = text[..from].char_indices().next_back()?;
                    following.captures_at(text, left)?.get(1)?
                }
            }
            Self::Fuzzy(needle) => return subsequence(text, needle, opts, stopped),
        };
        Some(vec![m.range()])
    }
}

// Ordered subsequence, one forward pass. Keep individual matches so that
// intervening text is never highlighted as if it were part of the query.
fn subsequence(
    text: &str,
    needle: &[char],
    opts: Options,
    stopped: &impl Fn() -> bool,
) -> Option<Vec<Range<usize>>> {
    let mut hits = Vec::new();
    for (i, (at, c)) in text.char_indices().enumerate() {
        if i % 1024 == 0 && stopped() {
            return None;
        }
        let wanted = needle[hits.len()];
        if c != wanted && (opts.case_sensitive || !c.to_lowercase().eq(wanted.to_lowercase())) {
            continue;
        }
        let end = at + c.len_utf8();
        if opts.whole_word
            && ((hits.is_empty() && text[..at].chars().next_back().is_some_and(word))
                || (hits.len() + 1 == needle.len() && text[end..].chars().next().is_some_and(word)))
        {
            continue;
        }
        hits.push(at..end);
        if hits.len() == needle.len() {
            return Some(hits);
        }
    }
    None
}

fn excerpt(text: &str, mut hits: Vec<Range<usize>>, mut truncated: bool) -> Excerpt {
    hits.sort_unstable_by_key(|m| m.start);
    let start = text[..hits[0].start]
        .char_indices()
        .rev()
        .nth(BEFORE - 1)
        .map_or(0, |(i, _)| i);
    let end = text[start..]
        .char_indices()
        .nth(EXCERPT)
        .map_or(text.len(), |(i, _)| start + i);
    let prefix = usize::from(start > 0);
    let utf16 = |at: usize| prefix + text[start..at].encode_utf16().count();
    let mut ranges: Vec<[usize; 2]> = Vec::new();
    for m in hits {
        if m.end > end {
            truncated = true;
        }
        if m.is_empty() || m.start >= end {
            continue;
        }
        let (a, b) = (utf16(m.start), utf16(m.end.min(end)));
        if let Some(last) = ranges.last_mut().filter(|last| last[1] >= a) {
            last[1] = last[1].max(b);
        } else if ranges.len() < MAX_RANGES {
            ranges.push([a, b]);
        } else {
            truncated = true;
            break;
        }
    }
    let mut snippet = String::new();
    if start > 0 {
        snippet.push('…');
    }
    snippet.push_str(&text[start..end]);
    if end < text.len() {
        snippet.push('…');
    }
    Excerpt {
        snippet,
        ranges,
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn find(text: &str, term: &str, options: Options) -> Option<Excerpt> {
        Query::new(&[term.to_string()], options)
            .unwrap()
            .excerpt(text, || false)
    }

    #[test]
    fn literal_search_escapes_syntax_and_maps_unicode_to_utf16() {
        let text = "😀 U.a+t 🎛️ u.A+T";
        let all = find(text, "u.a+t", Options::default()).unwrap();
        assert_eq!(all.snippet, text);
        assert_eq!(all.ranges, [[3, 8], [13, 18]]);
        assert!(find(
            text,
            "u.a+t",
            Options {
                case_sensitive: true,
                ..Options::default()
            }
        )
        .is_none());
        assert_eq!(
            find("😀İ中文𐐀", "中文𐐀", Options::default())
                .unwrap()
                .ranges,
            [[3, 7]]
        );
        assert!(find("uXaatt", "u.a+t", Options::default()).is_none());
    }

    #[test]
    fn whole_word_handles_han_marks_digits_underscores_and_alternation() {
        let whole = Options {
            whole_word: true,
            ..Options::default()
        };
        for s in [
            "字温度",
            "温度1",
            "温度_",
            "温度\u{301}",
            "二温度计",
            "温度٢",
        ] {
            assert!(find(s, "温度", whole).is_none(), "{s}");
        }
        assert_eq!(
            find("【温度】 温度", "温度", whole).unwrap().ranges,
            [[1, 3], [5, 7]]
        );
        let re = Options {
            regex: true,
            ..whole
        };
        assert_eq!(
            find("redraw draw", "dr|draw", re).unwrap().ranges,
            [[7, 11]]
        );
        assert!(find("e\u{301}", "e", whole).is_none());
    }

    #[test]
    fn whole_word_rescans_share_unicode_delimiters_and_always_advance() {
        let whole = Options {
            whole_word: true,
            ..Options::default()
        };
        let re = Options {
            regex: true,
            ..whole
        };
        assert_eq!(find(" aa", "a*", re).unwrap().ranges, [[1, 3]]);
        assert_eq!(find("😀😀", "😀", whole).unwrap().ranges, [[0, 4]]);
        assert_eq!(find("a  aa", "a*", re).unwrap().ranges, [[0, 1], [3, 5]]);
        assert_eq!(
            find("draw　dr draw", "dr|draw", re).unwrap().ranges,
            [[0, 4], [5, 7], [8, 12]]
        );
        assert_eq!(find("😀aa", "a*", re).unwrap().ranges, [[2, 4]]);
        assert_eq!(find("aa aa", "^aa", re).unwrap().ranges, [[0, 2]]);
        assert_eq!(find("a#a", "a", whole).unwrap().ranges, [[0, 1], [2, 3]]);
    }

    #[test]
    fn regex_reports_invalid_or_expensive_patterns_and_bounds_zero_width() {
        let re = Options {
            regex: true,
            ..Options::default()
        };
        for bad in [r"(", r"(x)\1", r"(?=x)", r"(ab){99999999}"] {
            let err = Query::new(&[bad.into()], re).err().unwrap();
            assert!(err.contains("正则"), "{err}");
        }
        assert!(find(&("a".repeat(80000) + "!"), "^(a+)+$", re).is_none());
        let hit = find("😀 aa22 AA44", r"a+\d+", re).unwrap();
        assert_eq!(hit.ranges, [[3, 7], [8, 12]]);
        assert!(find(
            "AA44",
            r"a+\d+",
            Options {
                case_sensitive: true,
                ..re
            }
        )
        .is_none());
        assert!(find("a", "^", re).unwrap().ranges.is_empty());
        assert_eq!(find("a", "^a$", re).unwrap().ranges, [[0, 1]]);
    }

    #[test]
    fn zero_width_regex_keeps_later_highlights_and_stops_at_a_boundary() {
        let re = Options {
            regex: true,
            ..Options::default()
        };
        let hit = find("😀aaa界aa", "a*", re).unwrap();
        assert_eq!(hit.ranges, [[2, 5], [6, 8]]);
        assert!(!hit.truncated);
        let empty = find("", "^$", re).unwrap();
        assert!(empty.ranges.is_empty());
        assert!(find(&"界".repeat(800), "x*", re).unwrap().truncated);
        // Hundreds of leading zero-width hits must not push the first
        // visible match out of both the range budget and the excerpt.
        for n in [MAX_RANGES - 1, MAX_RANGES, MAX_RANGES + 1, 400] {
            let text = format!("{}aaa", "😀".repeat(n));
            let hit = find(&text, "a*", re).unwrap();
            assert!(hit.snippet.ends_with("aaa"));
            let at = hit.snippet.encode_utf16().count() - 3;
            assert_eq!(hit.ranges, [[at, at + 3]]);
            assert!(!hit.truncated);
        }
        let long = find(&("ok ok ".repeat(4000)), "ok", re).unwrap();
        assert!(long.truncated);
        assert_eq!(long.ranges, [[0, 2]]);
    }

    #[test]
    fn fuzzy_matches_in_order_and_highlights_only_matched_characters() {
        let fuzzy = Options {
            fuzzy: true,
            ..Options::default()
        };
        let hit = find("😀 K-Dock!", "kdk", fuzzy).unwrap();
        assert_eq!(hit.ranges, [[3, 4], [5, 6], [8, 9]]);
        assert!(find("abc", "acb", fuzzy).is_none());
        assert!(find(
            "K-Dock",
            "kdk",
            Options {
                case_sensitive: true,
                ..fuzzy
            }
        )
        .is_none());
        let whole = Options {
            whole_word: true,
            ..fuzzy
        };
        assert!(find("AK-Dock", "kdk", whole).is_none());
        assert!(find("K-Docks", "kdk", whole).is_none());
        assert!(find(" K-Dock!", "kdk", whole).is_some());
        assert_eq!(
            find("温🌡度", "温度", fuzzy).unwrap().ranges,
            [[0, 1], [3, 4]]
        );
    }

    #[test]
    fn excerpts_clip_at_scalar_boundaries_and_cancel_inside_a_long_fuzzy_scan() {
        let hit = find(
            &"🌡".repeat(600),
            "🌡+",
            Options {
                regex: true,
                ..Options::default()
            },
        )
        .unwrap();
        assert_eq!(hit.snippet.chars().count(), 241);
        assert_eq!(hit.ranges, [[0, 480]]);
        assert!(hit.truncated);
        let query = Query::new(
            &["xy".into()],
            Options {
                fuzzy: true,
                ..Options::default()
            },
        )
        .unwrap();
        let calls = std::cell::Cell::new(0);
        assert!(query
            .excerpt(&format!("x{}y", "a".repeat(5000)), || {
                calls.set(calls.get() + 1);
                calls.get() > 2
            })
            .is_none());
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn validation_rejects_ambiguous_modes_or_out_of_limit_queries() {
        let opts = Options::default();
        for invalid in [
            vec![],
            vec!["".into()],
            vec!["x".repeat(1025)],
            vec!["a".into(); 33],
        ] {
            assert!(Query::new(&invalid, opts).is_err());
        }
        assert!(Query::new(
            &["a".into()],
            Options {
                fuzzy: true,
                regex: true,
                ..opts
            }
        )
        .is_err());
    }
}
