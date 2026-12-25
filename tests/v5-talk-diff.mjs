import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeDiffError,
  formatTalkLineComment,
  normalizeDiffErrorCode,
  resolveTargetMember,
} from "../src/agent-talk-diff.js";
import { recipients } from "../src/agent-talk-mentions.js";

test("Talk #3 Diff: formatTalkLineComment preserves `/` in member names & spaces in paths", () => {
  assert.equal(
    formatTalkLineComment({ member: "UI/UX龙娘", path: "src/my folder/diff view.js", line: 42 }),
    "@UI/UX龙娘 src/my folder/diff view.js:L42 ",
  );
  // Stripping accidental leading @ / ＠ without corrupting `/`
  assert.equal(
    formatTalkLineComment({ member: "@CR龙娘", path: "src/agent-talk-diff.js", line: 7 }),
    "@CR龙娘 src/agent-talk-diff.js:L7 ",
  );
  // Verify mention resolver recognizes `@UI/UX龙娘 <path>:L<line> ` accurately!
  const members = [
    { id: 1, name: "Kyin", kind: "host" },
    { id: 11, name: "UI/UX龙娘", kind: "agent" },
    { id: 4, name: "CR龙娘", kind: "agent" },
  ];
  const snippet = formatTalkLineComment({ member: "UI/UX龙娘", path: "src/sub dir/panel.css", line: 19 });
  assert.deepEqual(recipients(snippet, members).map((m) => m.name), ["UI/UX龙娘"]);

  // Empty member falls back cleanly to `<path>:L<line> `
  assert.equal(
    formatTalkLineComment({ member: "", path: "src/a b.js", line: 3 }),
    "src/a b.js:L3 ",
  );
  // Empty path produces empty string (no bogus comment)
  assert.equal(formatTalkLineComment({ member: "CR龙娘", path: "  ", line: 5 }), "");
});

test("Talk #3 Diff: resolveTargetMember prefers active selection then online agent", () => {
  const members = [
    { id: 1, name: "Kyin", kind: "host", online: true },
    { id: 4, name: "CR龙娘", kind: "agent", online: false },
    { id: 11, name: "UI/UX龙娘", kind: "agent", online: true },
  ];
  assert.equal(resolveTargetMember(members, ""), "UI/UX龙娘");
  assert.equal(resolveTargetMember(members, "CR龙娘"), "CR龙娘");
  assert.equal(resolveTargetMember(members, "已离开成员"), "UI/UX龙娘");
  assert.equal(resolveTargetMember([{ id: 1, name: "Kyin", kind: "host", online: true }], ""), "Kyin");
  assert.equal(resolveTargetMember([], "CR龙娘"), "");
});

test("Talk #3 Diff: normalizeDiffErrorCode & describeDiffError map all backend error codes (zh & en)", () => {
  for (const code of ["diffTimeout", "diffGit", "diffRoot", "diffPath", "diffRead", "missing", "room"]) {
    assert.equal(normalizeDiffErrorCode(code), code);
    assert.equal(normalizeDiffErrorCode(new Error(`failed: ${code}`)), code);
    const zh = describeDiffError(code, { isEnglish: false });
    const en = describeDiffError(code, { isEnglish: true });
    assert.equal(zh.code, code);
    assert.equal(en.code, code);
    assert.ok(zh.title.length > 0 && zh.detail.length > 0);
    assert.ok(en.title.length > 0 && en.detail.length > 0);
    assert.notEqual(zh.title, en.title, `Expected distinct zh/en titles for ${code}`);
  }
});
