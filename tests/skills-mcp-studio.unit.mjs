import assert from "node:assert/strict";
import {
  parseSkillMarkdown,
  composeSkillMarkdown,
  splitCmdArgs,
  joinCmdArgs,
  parseMcpImportJson,
} from "../src/skills-mcp-studio.js";

// 1. SKILL.md YAML frontmatter round-trip
const rawSkill = `---\nname: uart-debug\ndescription: Troubleshoot serial boot logs\nauthor: test\n---\n\n1. Check baud rate.\n2. Verify DTR/RTS.\n`;
const parsed = parseSkillMarkdown(rawSkill);
assert.equal(parsed.name, "uart-debug");
assert.equal(parsed.description, "Troubleshoot serial boot logs");
assert.deepEqual(parsed.extraLines, ["author: test"]);
assert.ok(parsed.body.includes("Check baud rate."));

const recomposed = composeSkillMarkdown(parsed);
const reparsed = parseSkillMarkdown(recomposed);
assert.equal(reparsed.name, "uart-debug");
assert.equal(reparsed.description, "Troubleshoot serial boot logs");
assert.deepEqual(reparsed.extraLines, ["author: test"]);
assert.equal(reparsed.body.trim(), parsed.body.trim());

// Colon in description gets safely quoted
const withColon = composeSkillMarkdown({ name: "gpio", description: "Mode: pull-up check", body: "Run probe." });
assert.equal(parseSkillMarkdown(withColon).description, "Mode: pull-up check");

// 2. Command arg splitting / joining with quoted Windows paths
const args = splitCmdArgs(`-y @modelcontextprotocol/server-filesystem "C:\\My Projects\\KDock"`);
assert.deepEqual(args, ["-y", "@modelcontextprotocol/server-filesystem", "C:\\My Projects\\KDock"]);
assert.equal(joinCmdArgs(args), `-y @modelcontextprotocol/server-filesystem "C:\\My Projects\\KDock"`);

// 3. MCP JSON import: standard mcpServers wrapper (stdio + remote HTTP)
const batch = parseMcpImportJson(JSON.stringify({
  mcpServers: {
    fs: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\work"],
      env: { NODE_ENV: "production" },
    },
    exa: {
      url: "https://mcp.exa.ai/mcp",
      headers: { Authorization: "Bearer demo" },
      enabled: false,
    },
  },
}));
assert.equal(batch.error, "");
assert.equal(batch.servers.length, 2);
assert.equal(batch.servers[0].id, "fs");
assert.equal(batch.servers[0].command, "npx");
assert.deepEqual(batch.servers[0].args, ["-y", "@modelcontextprotocol/server-filesystem", "D:\\work"]);
assert.deepEqual(batch.servers[0].env, { NODE_ENV: "production" });
assert.equal(batch.servers[0].enabled, true);
assert.equal(batch.servers[1].id, "exa");
assert.equal(batch.servers[1].url, "https://mcp.exa.ai/mcp");
assert.deepEqual(batch.servers[1].headers, { Authorization: "Bearer demo" });
assert.equal(batch.servers[1].enabled, false);

// 4. MCP JSON import: single server object & invalid JSON error
const single = parseMcpImportJson(JSON.stringify({ id: "fetch", command: "uvx", args: ["mcp-server-fetch"] }));
assert.equal(single.error, "");
assert.equal(single.servers.length, 1);
assert.equal(single.servers[0].id, "fetch");

const bad = parseMcpImportJson("{ broken");
assert.ok(bad.error.length > 0);
assert.equal(bad.servers.length, 0);

console.log(JSON.stringify({ ok: true, tests: 4 }));
