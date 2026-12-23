import assert from "node:assert/strict";
import {
  createSkillsMcpStudio,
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

// 5. Escaped scalars must not accumulate quoting over repeated edits.
for (const description of [
  'Mode: "quoted" # note\nD:\\work\\probe',
  "C:\\tools\\new\\serial",
  "'already quoted'",
  'literal \\n and \\" plus line\nbreak',
]) {
  const skill = { name: "serial", description, body: "Body", extraLines: ["owner: qa"] };
  let text = composeSkillMarkdown(skill);
  for (let count = 0; count < 3; count++) {
    const parsed = parseSkillMarkdown(text);
    assert.equal(parsed.description, description);
    assert.deepEqual(parsed.extraLines, skill.extraLines);
    const next = composeSkillMarkdown(parsed);
    assert.equal(next, text);
    text = next;
  }
}
assert.equal(parseSkillMarkdown("---\nname: 'it''s'\n---\n").name, "it's");
assert.match(parseMcpImportJson('{"a":{"command":"1"}," a ":{"command":"2"}}').error, /Duplicate/);

// 6. Use the real form and JSON handlers with a fake DOM and a recording backend.
{
  const nodes = new Map();
  const node = () => ({
    value: "", querySelector: get, querySelectorAll: (selector) =>
      selector.includes("mp-ed-tab") ? [get("json-tab")] : [],
    appendChild() {}, getClientRects: () => [],
  });
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  }
  const previous = globalThis.document;
  globalThis.document = { getElementById: get, createElement: node, querySelector: () => null };
  try {
    // Mirror the prefilled textarea when the editor swaps tabs.
    Object.defineProperty(get("mcp-studio-root"), "innerHTML", {
      set(html) {
        const field = html.match(/<textarea id="mp-json-input"[^>]*>([\s\S]*?)<\/textarea>/);
        if (field) get("mp-json-input").value = field[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&");
      },
    });
    const writes = [], prompts = [], notices = [];
    let allow = false, reloads = 0, failId = "";
    const studio = createSkillsMcpStudio({
      getLang: () => "en",
      getMcps: () => [{ id: "existing", name: "My Server", enabled: false, url: "https://old.test" }],
      agConfirm: async (text, title, danger) => { prompts.push({ text, danger }); return allow; },
      toast: (text, error) => notices.push({ text, error }),
      onMcpsReload: async () => { reloads++; },
      invoke: async (cmd, args) => {
        if (cmd === "mcp_path_hint") return "";
        assert.equal(cmd, "mcp_save");
        writes.push(args.server);
        if (args.server.id === failId) throw new Error("save failed");
      },
    });
    await studio.mountMcp();
    get("mp-btn-add").onclick();
    get("mp-f-id").value = "existing";
    get("mp-f-url").value = "https://new.test";
    await get("mp-ed-save").onclick();
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].danger, true);
    assert.match(prompts[0].text, /existing/);
    assert.equal(writes.length, 0);
    assert.equal(reloads, 0);

    // 7. Re-entry while waiting for confirmation cannot duplicate the save.
    allow = true;
    const saving = get("mp-ed-save").onclick();
    assert.equal(get("mp-ed-save").disabled, true);
    await Promise.all([saving, get("mp-ed-save").onclick()]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].enabled, false);
    assert.equal(reloads, 1);
    assert.equal(get("mcp-studio-root").inert, false);

    // 8. Confirm the entire batch before the first write, even for a later conflict.
    get("mp-btn-json").onclick();
    get("mp-json-input").value = JSON.stringify({
      mcpServers: { added: { command: "a" }, existing: { command: "b" }, last: { command: "c" } },
    });
    get("mp-json-input").oninput();
    allow = false;
    await get("mp-json-save").onclick();
    assert.equal(writes.length, 1);
    assert.match(prompts.at(-1).text, /existing/);

    // 9. Partial writes still reload once and identify the failure, leaving the input editable.
    allow = true;
    failId = "existing";
    const submit = get("mp-json-save").onclick;
    await Promise.all([submit(), submit()]);
    assert.deepEqual(writes.map((item) => item.id), ["existing", "added", "existing"]);
    assert.equal(reloads, 2);
    assert.match(notices.at(-1).text, /1\/3.*existing.*save failed/);
    assert.equal(notices.at(-1).error, true);
    assert.equal(get("mp-json-save").disabled, false);
    assert.equal(get("mcp-studio-root").inert, false);
    failId = "";
    await submit();
    assert.equal(reloads, 3);
    assert.match(notices.at(-1).text, /3\/3/);

    // 10. An import without metadata must keep the existing name and disabled state.
    const overwritten = writes.at(-2);
    assert.equal(overwritten.id, "existing");
    assert.equal(overwritten.enabled, false);
    assert.equal(overwritten.name, "My Server");
    assert.equal(writes.at(-1).enabled, true);
    assert.equal(writes.at(-1).name, "last");

    // 11. Edit → JSON → save preserves the original values, including false.
    get(".act-edit").onclick();
    const tab = get("json-tab");
    tab.value = "json";
    tab.onchange();
    const prefilled = JSON.parse(get("mp-json-input").value).mcpServers.existing;
    assert.deepEqual(prefilled, { url: "https://old.test", name: "My Server", enabled: false });
    await get("mp-json-save").onclick();
    assert.equal(writes.at(-1).name, "My Server");
    assert.equal(writes.at(-1).enabled, false);
    assert.equal(writes.at(-1).url, "https://old.test");

    // 12. Explicit changes win over stored metadata.
    get("mp-btn-json").onclick();
    get("mp-json-input").value = JSON.stringify({
      mcpServers: { existing: { ...prefilled, name: "New name", enabled: true } },
    });
    get("mp-json-input").oninput();
    await get("mp-json-save").onclick();
    assert.equal(writes.at(-1).enabled, true);
    assert.equal(writes.at(-1).name, "New name");
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

console.log(JSON.stringify({ ok: true, tests: 12 }));
