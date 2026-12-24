import { findMatches } from "./page-find-matches.js";
import { batchSearch, matchCatalog } from "./search-modes.js";

// User regexes are interruptible without blocking either search surface.
self.onmessage = ({data}) => self.postMessage(data.batch ? batchSearch(data.batch) : data.entries ? matchCatalog(data) : findMatches(data));
