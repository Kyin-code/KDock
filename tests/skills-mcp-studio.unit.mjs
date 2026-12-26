import assert from "node:assert/strict";
import {
  createSkillsMcpStudio,
  parseSkillMarkdown, mcpTransportInfo,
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
for (const text of ['{"token": ZZZfake42}', "ZZZfake42", '{"ZZZfake42": }']) {
  const parsed = parseMcpImportJson(text);
  assert.deepEqual(parsed.servers, []);
  assert.match(parsed.error, /^Invalid JSON(?: · position \d+)?$/);
}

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

const extended = parseSkillMarkdown([
  "\uFEFF---", "name: gpio", "description: >-", "  Inspect", "  boot", "scope: workspace",
  "tags: [uart, boot, uart]", "triggers:", "  - 'boot, please'", "  - 诊断",
  "metadata:", "  name: keep-me", "allowed-tools: Read", "---", "", "Instructions",
].join("\r\n"));
assert.equal(extended.name, "gpio");
assert.equal(extended.description, "Inspect boot");
assert.deepEqual(extended.tags, ["uart", "boot"]);
assert.deepEqual(extended.triggers, ["boot, please", "诊断"]);
assert.equal(extended.declaredScope, "workspace");
assert.deepEqual(extended.extraLines, ["metadata:", "  name: keep-me", "allowed-tools: Read"]);
const roundTrip = parseSkillMarkdown(composeSkillMarkdown({ ...extended, scope: "global" }));
assert.deepEqual(roundTrip.tags, extended.tags);
assert.deepEqual(roundTrip.triggers, extended.triggers);
assert.deepEqual(roundTrip.extraLines, extended.extraLines);
assert.equal(roundTrip.declaredScope, "workspace");
assert.equal(mcpTransportInfo({ command: "node" }).label, "stdio");
assert.match(mcpTransportInfo({ url: "https://example.test/sse?key=private" }).label, /V1.*SSE/);
assert.match(mcpTransportInfo({ url: "https://example.test/mcp" }).label, /V2.*Streamable HTTP/);
assert.ok(mcpTransportInfo({ url: "file:///tmp/test" }).invalid);
assert.match(mcpTransportInfo({ url: "http://localhost/mcp" }, true).detail, /hint only/);
// 15–18. Exercise the same event handlers the studio binds in a WebView.
{
  const nodes = new Map(), cards = [], notices = [], writes = [], reads = [], prompts = [];
  const pending = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  }
  const node = () => {
    const children = new Map();
    return {
      value: "", getClientRects: () => [],
      querySelectorAll: sel => sel.includes("sk-ed-mode") ? [get("raw"), get("form")] : [],
      querySelector(sel) {
        if (!children.has(sel)) children.set(sel, node());
        return children.get(sel);
      },
      appendChild(card) { cards.push(card); },
    };
  };
  get("raw").value = "raw";
  get("form").value = "form";
  let body = "";
  Object.defineProperty(get("sk-tab-body"), "innerHTML", {
    set(html) {
      body = html;
      for (const match of html.matchAll(/<textarea id="(sk-ed-[\w-]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
        get(match[1]).value = match[2].replace(/\r\n/g, "\n");
      }
      for (const match of html.matchAll(/<input id="(sk-ed-[\w-]+)" value="([^"]*)"/g)) get(match[1]).value = match[2];
    },
  });
  const workspaces = ["A", "B"].map(path => ({ path }));
  const previous = globalThis.document;
  globalThis.document = {
    getElementById: id => id.startsWith("sk-ed-") && !body.includes('id="' + id + '"') ? null : get(id),
    createElement: node, querySelector: () => null,
  };
  try {
    const workspaceRequests = [], archives = [], archiveCalls = [], globalSkills = [], switches = [];
    let raw = "\uFEFF---\r\nname: same\r\ntags: [one, two]\r\n---\r\n\r\nBody  \r\n";
    const servers = [{ id: "same", url: "https://a.test" }];
    const firstList = pending(), tools = pending();
    const reflected = "qZ + § + fakeAuthPrivate + fakeBasicPrivate";
    let failProbe = false;
    let toolsCalls = 0;
    const studio = createSkillsMcpStudio({
      getLang: () => "en", getCurrentWorkspace: () => "A", getGlobalSkills: () => globalSkills,
      onSkillsReload: async () => {}, getMcps: () => servers,
      agConfirm: async msg => { prompts.push(msg); return msg.startsWith("Permanently"); },
      toast: msg => notices.push(msg),
      invoke: async (cmd, args) => {
        if (cmd === "agent_workspaces") return workspaces;
        if (cmd === "agent_skill_archive") return archives;
        if (cmd.startsWith("agent_skill_archive_")) archiveCalls.push([cmd, args]);
        if (cmd === "agent_skill_set_enabled") switches.push(args);
        if (cmd === "agent_skills_workspace") return workspaceRequests.shift()?.promise || [{ slug: "same", source: args.workspace }];
        if (cmd === "agent_skill_read") { reads.push(args); return raw; }
        if (cmd === "agent_skill_save") writes.push(args);
        if (cmd === "mcp_test") assert.fail("tool discovery must not perform a second handshake");
        if (cmd === "mcp_tools" && args.id === "privacy") {
          if (failProbe) throw Error("Probe failed " + reflected);
          return [{ name: "Probe OK", description: reflected }];
        }
        if (cmd === "mcp_tools") return ++toolsCalls === 1 ? firstList.promise : tools.promise;
        return "";
      },
    });
    await studio.mountSkills();
    const cardA = cards.at(-1);
    const a = pending(), b = pending();
    workspaceRequests.push(a, b);
    const switchTo = value => get("sk-ws-pick").onchange({ target: { value } });
    const old = switchTo("A"), latest = switchTo("B");
    assert.ok(get("sk-cards").inert);
    await cardA.querySelector(".act-edit").onclick();
    await cardA.querySelector(".act-del").onclick();
    assert.equal(reads.length + prompts.length, 0);
    b.resolve([{ slug: "same", description: "from B" }]);
    await latest;
    a.resolve([{ slug: "same", description: "from A" }]);
    await old;
    const cardB = cards.at(-1);
    assert.match(cardB.innerHTML, /from B/);
    await cardB.querySelector(".act-del").onclick();
    assert.match(prompts.at(-1), /workspace B/);
    await cardB.querySelector(".act-edit").onclick();
    assert.equal(reads.at(-1).workspace, "B");
    assert.match(body, /id="sk-ed-desc"/);
    get("raw").onchange();
    get("sk-ed-raw").value = get("sk-ed-raw").value.replace(/\r\n/g, "\n");
    await get("sk-ed-save").onclick();
    assert.equal(writes.at(-1).content, raw);
    assert.equal(writes.at(-1).workspace, "B");

    raw = "---\r\nname: same # title\r\ntags:\r\n  - x\r\n  # group\r\n\r\n  - y\r\n---\r\nKeep\r\n";
    await cards.at(-1).querySelector(".act-edit").onclick();
    assert.match(body, /id="sk-ed-raw"/);
    get("form").onchange();
    assert.match(body, /id="sk-ed-raw"/);
    get("sk-ed-raw").value = raw.replace(/\r\n/g, "\n");
    await get("sk-ed-save").onclick();
    assert.equal(writes.at(-1).content, raw);

    get("sk-btn-new").onclick();
    get("sk-ed-name").value = "fresh";
    get("raw").onchange();
    get("sk-ed-scope").value = "workspace";
    get("sk-ed-scope").onchange();
    assert.match(body, /id="sk-ed-ws"/);
    get("sk-ed-ws").value = "A";
    get("sk-ed-ws").onchange();
    await get("sk-ed-save").onclick();
    assert.equal(writes.at(-1).workspace, "A");
    assert.equal(writes.at(-1).scope, "workspace");
    assert.match(writes.at(-1).content, /name: fresh/);

    // 19. Raw name is metadata. Saving unchanged source must address the stored slug.
    raw = "---\nname: another\n---\nBody\n";
    await cards.at(-1).querySelector(".act-edit").onclick();
    get("raw").onchange();
    assert.match(get("sk-ed-names").textContent, /same.*another/);
    get("sk-ed-raw").value = raw.replace("another", "same");
    get("sk-ed-raw").oninput();
    assert.equal(get("sk-ed-names").hidden, true);
    get("sk-ed-raw").value = raw;
    await get("sk-ed-save").onclick();
    assert.equal(writes.at(-1).name, "same");
    assert.equal(writes.at(-1).content, raw);

    // Raw → form → changed description: storage and metadata must stay independent.
    const checkStorage = async (storage, declared) => {
      get("raw").onchange();
      get("sk-ed-raw").value = "---\nname: " + declared + "\n---\nOriginal body\n";
      get("form").onchange();
      assert.equal(get("sk-ed-name").value, storage);
      assert.equal(get("sk-ed-declared-name").value, declared);
      get("sk-ed-desc").value = "changed";
      await get("sk-ed-save").onclick();
      const saved = writes.at(-1);
      assert.equal(saved.name, storage);
      assert.equal(parseSkillMarkdown(saved.content).name, declared);
      assert.equal(parseSkillMarkdown(saved.content).description, "changed");
      assert.match(saved.content, /Original body/);
    };
    get("sk-btn-new").onclick();
    get("sk-ed-name").value = "B";
    await checkStorage("B", "A");
    const stored = pending();
    workspaceRequests.push(stored);
    stored.resolve([{ slug: "S", source: "workspace" }]);
    await studio.mountSkills();
    raw = "---\nname: old\n---\nBody\n";
    await cards.at(-1).querySelector(".act-edit").onclick();
    await checkStorage("S", "B");

    // An existing file need not have a declared name. No-op edits preserve its exact bytes.
    raw = "\uFEFF---\r\ndescription: existing  \r\ntags: [one, two]\r\n---\r\n\r\nBody  \r\n";
    for (const switchToSource of [false, true]) {
      await cards.at(-1).querySelector(".act-edit").onclick();
      assert.equal(get("sk-ed-declared-name").value, "");
      if (switchToSource) {
        get("raw").onchange();
        assert.equal(get("sk-ed-raw").value, raw);
        get("sk-ed-raw").value = raw.replace(/\r\n/g, "\n");
      }
      await get("sk-ed-save").onclick();
      assert.equal(writes.at(-1).name, "same");
      assert.equal(writes.at(-1).content, raw);
    }

    // 20. Archive edits prefer stable IDs; a legacy slug has to be unambiguous.
    archives.push(
      { archiveId: "id-A", slug: "same", workspace: "A" },
      { archiveId: "id-B", slug: "same", workspace: "B" },
      { slug: "older" }, { slug: "same" },
    );
    await studio.mountSkills();
    get("sk-btn-archive").onclick();
    const [rowA, rowB, legacy, duplicate] = cards.filter(c => c.className === "sms-mini-row").slice(-4);
    assert.match(rowB.innerHTML, /id-B/);
    await rowA.querySelector(".act-g").onclick();
    await rowB.querySelector(".act-w").onclick();
    await rowB.querySelector(".act-d").onclick();
    assert.match(prompts.at(-1), /id-B/);
    await legacy.querySelector(".act-g").onclick();
    await duplicate.querySelector(".act-g").onclick();
    assert.deepEqual(archiveCalls, [
      ["agent_skill_archive_restore", { name: "id-A", scope: "global" }],
      ["agent_skill_archive_restore", { name: "id-B", scope: "workspace", workspace: "B" }],
      ["agent_skill_archive_delete", { name: "id-B" }],
      ["agent_skill_archive_restore", { name: "older", scope: "global" }],
    ]);
    assert.match(notices.at(-1), /ambiguous/);

    // 21. Use actual backend scope for toggles, including legacy and built-in skills.
    globalSkills.push({ slug: "same", source: "builtin", enabled: true });
    const list = pending();
    list.resolve([{ slug: "same", source: "legacy", tags: ["<tag>"], triggers: ["probe"] }]);
    workspaceRequests.push(list);
    await studio.mountSkills();
    const [builtin, local] = cards.slice(-2);
    assert.match(local.innerHTML, /Source · legacy/);
    assert.match(local.innerHTML, /&lt;tag&gt;/);
    assert.match(local.innerHTML, /probe/);
    assert.doesNotMatch(builtin.innerHTML, /act-del|act-move/);
    for (const card of [builtin, local]) {
      const sw = card.querySelector(".sms-sw input");
      sw.checked = false;
      await sw.onchange();
    }
    assert.deepEqual(switches, [
      { name: "same", scope: "builtin", on: false },
      { name: "same", scope: "workspace", workspace: "B", on: false },
    ]);
    await builtin.querySelector(".act-edit").onclick();
    assert.deepEqual(reads.at(-1), { name: "same", scope: "builtin" });
    assert.match(body, /sk-ed-raw[^>]*readonly/);
    assert.doesNotMatch(body, /id="sk-ed-(save|del)"/);

    await studio.mountMcp();
    const before = notices.length;
    const first = cards.at(-1).querySelector(".act-test").onclick();
    servers[0].url = "https://b.test";
    studio.onMcpsUpdated();
    firstList.resolve([{ name: "stale-tool" }]);
    await first;
    assert.equal(toolsCalls, 1);
    assert.equal(notices.length, before);
    const second = cards.at(-1).querySelector(".act-test").onclick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(toolsCalls, 2);
    servers.pop();
    studio.onMcpsUpdated();
    tools.resolve([{ name: "stale-tool" }]);
    await second;
    assert.equal(notices.length, before);

    // 25. Names and route hints remain usable, but the DOM and tooltips
    // outside the edit controls must not contain credentials or CLI values.
    const remote = {
      id: "remote", url: "https://testuser:passXYZ@api.example.test/mcp?key=keyXYZ&token=tokenXYZ#fragXYZ",
      headers: { Authorization: "Bearer headerXYZ" },
    };
    const localServer = {
      id: "local", command: "node", args: ["server.js", "--token", "argXYZ", "--password=cliXYZ"],
      env: { ACCESS: "envXYZ" },
    };
    servers.push(remote, localServer);
    studio.onMcpsUpdated();
    const [remoteCard, localCard] = cards.slice(-2);
    const sensitive = /testuser|passXYZ|keyXYZ|tokenXYZ|fragXYZ|headerXYZ|argXYZ|cliXYZ|envXYZ/;
    for (const card of [remoteCard, localCard]) {
      assert.doesNotMatch(card.innerHTML, sensitive);
      for (const [, title] of card.innerHTML.matchAll(/title="([^"]*)"/g)) assert.doesNotMatch(title, sensitive);
    }
    assert.match(remoteCard.innerHTML, /api\.example\.test\/mcp/);
    assert.match(localCard.innerHTML, /node/);
    // 26. Both successful and failed probes may echo credentials without the scheme.
    servers.push({
      id: "privacy", url: "https://user:qZ@example.test/mcp", env: { PASSWORD: "§" },
      headers: { Authorization: "Bearer fakeAuthPrivate", Other: "Basic fakeBasicPrivate" },
    });
    studio.onMcpsUpdated();
    const leaked = /qZ|§|fakeAuthPrivate|fakeBasicPrivate/;
    for (const fail of [false, true]) {
      failProbe = fail;
      await cards.at(-1).querySelector(".act-test").onclick();
      const html = cards.at(-1).innerHTML;
      assert.match(html, fail ? /Probe failed/ : /Probe OK/);
      assert.doesNotMatch(html, leaked);
      assert.doesNotMatch(notices.at(-1), leaked);
      if (fail) assert.match(notices.at(-1), /•••/);
      else assert.match(notices.at(-1), /连接成功|Connected/);
      assert.match(html, /•••/);
      for (const [, title] of html.matchAll(/title="([^"]*)"/g)) assert.doesNotMatch(title, leaked);
    }

    // 27. A syntax error must never copy the invalid fragment to preview or toast.
    get("mp-btn-json").onclick();
    const json = get("mp-json-input");
    json.value = '{"secret": ZZZfake42}';
    json.oninput();
    assert.match(get("mp-json-preview").innerHTML, /Invalid JSON/);
    assert.doesNotMatch(get("mp-json-preview").innerHTML, /ZZZfake42/);
    await get("mp-json-save").onclick();
    assert.match(notices.at(-1), /^Invalid JSON(?: · position \d+)?$/);
    json.value = JSON.stringify({ mcpServers: { remote, local: localServer } });
    json.oninput();
    assert.match(get("mp-json-preview").innerHTML, /api\.example\.test/);
    assert.doesNotMatch(get("mp-json-preview").innerHTML, sensitive);
    assert.match(json.value, /passXYZ/);
    remoteCard.querySelector(".act-edit").onclick();
    assert.match(get("mcp-studio-root").innerHTML, /passXYZ/);
    localCard.querySelector(".act-edit").onclick();
    assert.match(get("mcp-studio-root").innerHTML, /argXYZ/);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}
console.log(JSON.stringify({ ok: true, tests: 27 }));
