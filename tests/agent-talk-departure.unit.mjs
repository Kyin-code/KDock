import assert from "node:assert/strict";
import { departureTarget } from "../src/agent-talk-departure.js";

const host = { id: 1, name: "主持人", kind: "host" };
const water = { id: 2, name: "水", kind: "agent" };
const mercury = { id: 3, name: "水星", kind: "agent" };
const qa = { id: 4, name: "QA Lead", kind: "model" };
const guest = { id: 5, name: "访客", kind: "human" };
const dev = { id: 6, name: "C++ (UI)", kind: "agent" };
const room = [host, water, mercury, qa, guest, dev];

for (const [message, expected] of [
  ["@水，请你退出聊天室。", water],
  ["@水，你可以先下线了。", water],
  ["让水下线", water],
  ["水，离开吧！", water],
  ["请让 @水星 离开讨论室", mercury],
  ["  ＠水星：请先下线。  ", mercury],
  ["请把 @水 移出房间", water],
  ["请你让 QA Lead 退出当前聊天室", qa],
  ["麻烦 @qa lead 你先离开", qa],
  ["@QA Lead, please leave the chat.", qa],
  ["Please ask QA LEAD to leave this room!", qa],
  ["Please have @QA Lead exit the chatroom.", qa],
  ["remove @QA lead from the chat room", qa],
  ["Please remove @QA lead from the room", qa],
  ["@C++ (UI) go offline", dev],
  ["让C++ (UI)退出", dev],
]) {
  assert.equal(departureTarget(message, room), expected, message);
}

for (const message of [
  "", "退出", "让访客离开", "请让主持人退出", "请让 @未知 下线",
  "@所有人 退出", "请让@水和@水星下线", "@水 @水星 退出",
  "不要让水退出", "@水 请你不要离开聊天室", "@水，先别退出",
  "@水 退出？", "水退出了吗", "@水 要不要退出", "让水退出可以吗",
  "他说让水退出", "“@水 退出”", "举例：让水下线", "@水 退出后重新加入",
  "水退出了", "@水 离开聊天室了", "水下线了",
  "@水 请退出编辑器", "水退出了登录", "请让水下线\n再让水星上线",
  "先测试，再让 @水 离开聊天室", "水星退出，水继续", "@水 先退出，然后重启",
  "Can @QA Lead leave the chat?", "Please don't let @QA Lead leave",
  "@QA Lead please leave the files alone", "QA Lead said to leave",
  "@QA Lead leave and report", "someone@QA Lead leave", "@QA Lead left",
]) {
  assert.equal(departureTarget(message, room), null, message);
}

const ambiguous = [...room, { id: 7, name: "水你", kind: "agent" }];
assert.equal(departureTarget("水你退出", ambiguous), null);
assert.equal(departureTarget("@水，请你退出", ambiguous), water);
console.log("Agent Talk departure requests passed");
