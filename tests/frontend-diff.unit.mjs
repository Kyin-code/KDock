import assert from "node:assert/strict";
import {computeUnifiedDiff, MAX_DIFF_BYTES, MAX_DIFF_ROWS, diffPrefix} from "../src/diff-engine.js";
import {parsePatch, compareSnapshots} from "../src/diff-review.js";

const line=n=>Array.from({length:n},(_,i)=>"line "+i);
const n=MAX_DIFF_ROWS;
const common=line(n-1);
for(const [l,r,cut] of [
  [[...common,"x","y"],[...common,"x","z"],true],
  [[...common.slice(1),"a","b"],[...common.slice(1),"new"],false],
  [["first",...common],[...common,"last"],true],
]) {
  const diff=computeUnifiedDiff(l.join("\n"),r.join("\n"));
  assert.equal(diff.truncated,cut);
  assert.equal(diff.identical,false);
  assert.equal(diff.blocks.reduce((sum,b)=>sum+b.rows.length,0),n);
  if(!cut) assert.equal(diff.blocks.at(-1).rows.at(-1).rightNo,null);
}
for(const last of ["中","🚀"]){
  const full="x".repeat(MAX_DIFF_BYTES-Buffer.byteLength(last))+last;
  assert.equal(diffPrefix(full).truncated,false);
  const over="x"+full;
  for(const value of [over,[over]]) {
    const diff=computeUnifiedDiff(value,value);
    assert.ok(diff.byteTruncated && diff.truncated && !diff.identical);
    assert.equal(diff.leftLines[0],"x".repeat(MAX_DIFF_BYTES-Buffer.byteLength(last)+1));
  }
}
assert.equal(compareSnapshots({text:"a",truncated:true},{text:"a"}).identical,false);
assert.equal(compareSnapshots({text:"a"},{text:"a\n"}).identical,false);
const patch=parsePatch([
  "diff --git a/a.txt b/a.txt","--- a/a.txt","+++ b/a.txt","@@ -5,2 +8,2 @@ title",
  " same","--- content","+++ content","@@ -12,0 +16 @@","+new",
  "diff --git a/blob b/blob","Binary files a/blob and b/blob differ",
].join("\n"));
assert.equal(patch.truncated,false);
assert.equal(patch.files.length,2);
const [a,b]=patch.files;
assert.equal(a.added,2);assert.equal(a.deleted,1);
assert.equal(a.blocks[0].rows[1].kind,"meta");
assert.equal(a.blocks[1].rows[1].leftNo,6);
assert.equal(a.blocks[1].rows[1].rightNo,9);
assert.equal(a.blocks[1].rows[1].leftText,"-- content");
assert.equal(a.blocks[2].rows[0].rightNo,16);
assert.equal(b.added+b.deleted,0);
assert.equal(parsePatch("@@ -1,2 +1,2 @@\n x").truncated,true);
assert.equal(parsePatch("").files.length,0);
console.log("Diff rows, byte limits, snapshots and patch headers passed");
