// Startup fixture shared by the full-app layout and scene tests.
export async function mockDesktop(page, initial = {}, lang = "zh") {
  await page.addInitScript(({ initial, lang }) => {
    localStorage.setItem("kdock_lang", lang);
    let seq = 0;
    const callbacks = new Map();
    const session = { id: "test", ws: "default", title: "新对话" };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(fn) { callbacks.set(++seq, fn); return seq; },
      unregisterCallback(id) { callbacks.delete(id); },
      runCallback(id, event) { callbacks.get(id)?.(event); },
      async invoke(cmd, args) {
        if (cmd === "plugin:event|listen" && args.event === "link://data") {
          window.receive = callbacks.get(args.handler);
        }
        if (cmd.startsWith("plugin:event|")) return ++seq;
        if (cmd === "ui_prefs_get") return JSON.parse(sessionStorage.getItem("prefs")) || { themeStudio: initial };
        if (cmd === "ui_prefs_set") sessionStorage.setItem("prefs", JSON.stringify(args.prefs));
        if (cmd === "cache_items") return [
          {key:"speed", title:"出字速度统计", path:"speed.json", files:1, bytes:128, exists:true},
          {key:"sessions", title:"Agent 对话历史（含摘要与压缩前的原始记录）", path:"sessions", files:12, bytes:4096, exists:true, confirm:true},
          {key:"mcp", title:"MCP 服务配置", path:"mcp.json", files:1, bytes:1024, exists:true},
        ];
        if (cmd === "cache_delete" || cmd === "app_restart") window.destructiveCall = cmd;
        if (cmd === "list_ports") return [{ port_name: "COM7" }];
        if (cmd === "usb_diag") return { devices: [], hubs: [], serial: [] };
        if (cmd === "usbpcap_info") return { devices: [], installed: false };
        if (cmd === "adb_status") return { ok: false, path: "", version: "" };
        if (cmd === "agent_config_get") return { providers: [] };
        if (cmd === "agent_speed_get") return {};
        if (cmd === "runtime_analyzer_status") return { installed: false };
        if (["agent_skills", "mcp_list", "agent_tools", "agent_tools_list", "agent_workspaces"].includes(cmd)) return [];
        if (cmd === "agent_sessions") return [session];
        if (cmd === "agent_session_load") return { meta: session, events: [] };
        if (cmd === "get_stats") return { connected: false, tx_bytes: 0, rx_bytes: 0, log_lines: 0 };
        if (cmd === "get_log" || cmd === "net_interfaces") return [];
        if (cmd === "default_save_dir") return "D:/KDock";
        if (cmd === "theme_wallpaper_import") {
          const count = 1 + Number(sessionStorage.uploads || 0);
          sessionStorage.uploads = String(count);
          if (args.path === "missing.png" || !!args.path === !!args.dataBase64) throw "invalid";
          const id = count.toString(16).padStart(32, "0");
          const dataBase64 = args.dataBase64 || "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
          const image = { id, mime: "image/png", dataBase64, width: 1, height: 1, size: atob(dataBase64).length };
          sessionStorage.setItem(id, JSON.stringify(image));
          return image;
        }
        if (cmd === "theme_wallpaper_load") {
          const image = JSON.parse(sessionStorage.getItem(args.id));
          if (!image) throw "missing";
          return image;
        }
        if (cmd === "theme_wallpaper_delete") {
          sessionStorage.removeItem(args.id);
          return null;
        }
        return null;
      },
    };
  }, { initial, lang });
}
