import { findMatches } from "./page-find-matches.js";

// User regexes are interruptible without blocking the application.
self.onmessage = ({ data }) => self.postMessage(findMatches(data));
