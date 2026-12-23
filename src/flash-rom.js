/** 厂商 ROM Bootloader 烧录命令。
 *
 * 这些协议直接跑芯片出厂系统区里的下载器，不依赖 KDock 自有 bootloader、
 * YMODEM 或 SVC1。上层只负责判断 BOOT 模式、选串口/文件，再把命令交给
 * 已有的 flash_run 进程通道。
 */

export const FLASH_ROM_TOOL_IDS = new Set(["stm32dfu", "stm32uart", "esprom"]);

export function isFlashRomTool(tool) {
  return FLASH_ROM_TOOL_IDS.has(tool);
}

export function isSerialRomTool(tool) {
  return tool === "stm32uart" || tool === "esprom";
}

export function flashToolUi(tool) {
  const rom = isFlashRomTool(tool);
  return {
    rom,
    serialRom: isSerialRomTool(tool),
    dfu: tool === "stm32dfu",
    kdockOta: tool === "netudp",
    probe: !rom && tool !== "netudp",
  };
}

const local = (english, zh, en) => english ? en : zh;

export function romBootGuide(tool, english = false) {
  if (tool === "esprom") return local(english,
    "确认芯片型号和构建输出的偏移。经典 ESP32 手动下载：按住 BOOT (IO0)，按下并松开 EN，再松开 BOOT。串口 TX/RX 交叉并共地，先关闭占用串口的终端。",
    "Check the chip and build offsets. For classic ESP32, hold BOOT (IO0), press and release EN, then release BOOT. Cross TX/RX, share ground and close any open serial terminal.");
  const boot = local(english,
    "先核对芯片的系统存储器启动条件。支持 BOOT0 的常见板卡：BOOT0 拉高，脉冲复位 NRST。完成后恢复正常启动并复位。",
    "Check the chip’s system boot settings. On boards using BOOT0, set it high and pulse NRST. Restore normal boot and reset after programming.");
  return boot + (tool === "stm32dfu"
    ? local(english, "使用连接到 MCU 的 USB 数据口，核对 DFU 设备编号。", " Use the MCU USB data connector and check the DFU device number.")
    : local(english, "确认 ROM 支持的 UART 引脚，TX/RX 交叉、共地、释放串口。通常使用 8E1，WB0/WL3x 使用无校验。",
      " Check the ROM UART pins. Cross TX/RX, share ground and release the port. Usually 8E1, no parity for WB0/WL3x."));
}

function romAddress(value, english) {
  const raw = String(value ?? "").trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw) || Number(raw) > 0xffffffff) {
    throw new Error(local(english, "无效的烧录地址或偏移", "Invalid flash address or offset"));
  }
  return raw;
}

function romPort(value, english) {
  const raw = String(value ?? "");
  if (/^-|[\s\x00-\x1f\x7f-\x9f]/.test(raw)) throw new Error(local(english, "无效的端口名称", "Invalid port name"));
  return raw;
}

function romFile(value, english) {
  const raw = String(value ?? "");
  // Keep spaces inside a single file argument, never discard leading bytes.
  if (raw !== raw.trim() || /^-|[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) {
    throw new Error(local(english, "无效的固件文件名", "Invalid firmware file name"));
  }
  return raw;
}

function romBaud(value, english) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(local(english, "无效波特率", "Invalid baud rate"));
  }
  return Number(value);
}

function stm32Common(o) {
  const uart = o.tool === "stm32uart";
  const selected = romPort(o.port, o.english);
  const port = uart ? selected : romPort(o.dfuPort || (/^usb/i.test(selected) ? selected : "USB1"), o.english).toUpperCase();
  if (uart && !port) throw new Error(local(o.english, "STM32 UART ROM 需要选择串口", "Select a UART port"));
  if (!uart && !/^USB[1-9]\d*$/.test(port)) throw new Error(local(o.english, "请选择有效的 DFU 端口", "Select a valid DFU port"));
  const args = ["-c", "port=" + port];
  if (uart) {
    if (o.baud != null && o.baud !== "") args.push("br=" + romBaud(o.baud, o.english));
    args.push(o.parity === "NONE" ? "P=NONE" : "P=EVEN");
  }
  if (o.action === "flash" || o.action === "verify") {
    const file = romFile(o.file, o.english);
    if (!file) throw new Error(local(o.english, "先选择固件文件", "Select a firmware file"));
    args.push(o.action === "flash" ? "-w" : "-v", file);
    if (/\.bin$/i.test(file)) args.push(romAddress(o.addr === "" ? "0x08000000" : o.addr ?? "0x08000000", o.english));
    if (o.action === "flash") args.push("-v");
  } else if (o.action === "erase") {
    args.push("-e", "all");
  }
  if (o.action === "reset" || (["flash", "erase"].includes(o.action) && o.resetAfter !== false)) args.push("-rst");
  return args;
}

function espArgs(o) {
  const port = romPort(o.port, o.english);
  if (!port) throw new Error(local(o.english, "ESP ROM 烧录需要选择串口", "Select an ESP serial port"));
  const baud = o.baud == null || o.baud === "" ? 460800 : romBaud(o.baud, o.english);
  const args = ["--port", port, "--baud", String(baud)];
  if (o.action === "erase") return [...args, "erase_flash"];
  if (o.action === "reset") return [...args, "run"];
  args.push(o.action === "verify" ? "verify_flash" : "write_flash");
  if (o.images != null && !Array.isArray(o.images)) throw new Error(local(o.english, "无效的镜像列表", "Invalid image list"));
  const images = o.images?.length ? o.images : [{ addr: o.addr || "0x0", file: o.file }];
  const offsets = new Set();
  for (const image of images) {
    const file = romFile(image?.file, o.english);
    if (!file || !/\.bin$/i.test(file)) throw new Error(local(o.english, "ESP ROM 烧录只接受 .bin 文件", "ESP ROM requires .bin files"));
    const addr = romAddress(image.addr ?? image.offset, o.english);
    if (offsets.has(Number(addr))) throw new Error(local(o.english, "镜像偏移重复", "Duplicate image offset"));
    offsets.add(Number(addr));
    args.push(addr, file);
  }
  return args;
}

export const FLASH_ROM_TOOLS = {
  stm32dfu: { exe: "STM32_Programmer_CLI", mk: stm32Common },
  stm32uart: { exe: "STM32_Programmer_CLI", mk: stm32Common },
  esprom: { exe: "esptool", mk: espArgs },
};

// 附加参数只接受工具的已知选项。地址、镜像、连接参数和动作均由主表单负责。
function parseRomExtra({ extra, tool, action }, english) {
  const tokens = String(extra ?? "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const esp = tool === "esprom";
  const invalid = () => {
    throw new Error(local(english, "附加参数包含不支持的选项、重复项或无效的值", "Unsupported, duplicate or invalid extra argument"));
  };
  const rules = esp ? [
    [["--flash_size", "--flash-size", "-fs"], /^(?:detect|keep|[1248]MB|16MB)$/],
    [["--flash_freq", "--flash-freq", "-ff"], /^(?:keep|80m|40m|26m|20m)$/],
    [["--flash_mode", "--flash-mode", "-fm"], /^(?:keep|qio|qout|dio|dout)$/],
  ] : [
    [["-vb", "--verbosity"], /^[123]$/],
  ];
  if (esp && !["flash", "verify"].includes(action)) invalid();
  const seen = new Set();
  const result = [];
  for (let i = 0; i < tokens.length; i++) {
    const [key, inline, ...surplus] = tokens[i].split("=");
    const rule = rules.find(([names]) => names.includes(key));
    if (!rule || surplus.length || seen.has(rule)) invalid();
    const value = inline ?? tokens[++i];
    if (!rule[1].test(value)) invalid();
    seen.add(rule);
    result.push(key, value);
  }
  return result;
}

/** 预览和确认使用同一个执行快照。只有探测明确缺少 esptool 时才选择 Python 模块。 */
export function prepareRomFlash(o, { exe, esptoolAvailable, occupiedPorts = [], english = false } = {}) {
  if (!isFlashRomTool(o.tool) || !["erase", "reset", "verify", "flash"].includes(o.action)) {
    throw new Error(local(english, "不支持的 ROM 操作", "Unsupported ROM action"));
  }
  const port = String(o.port || "").trim();
  if (isSerialRomTool(o.tool) && occupiedPorts.some((p) => String(p).trim().toUpperCase() === port.toUpperCase())) {
    throw new Error(local(english, `${port} 已被占用，请先断开对应传输连接。`, `Disconnect the transfer using ${port} first.`));
  }
  const tool = FLASH_ROM_TOOLS[o.tool];
  const python = o.tool === "esprom" && !exe && esptoolAvailable === false;
  const command = python ? "python" : exe || tool.exe;
  const args = tool.mk({ ...o, english });
  if (python) args.unshift("-m", "esptool");
  args.push(...parseRomExtra(o, english));
  const guide = romBootGuide(o.tool, english);
  const target = isSerialRomTool(o.tool) ? port : args[1].slice(5);
  const summary = local(english, "请确认目标与操作", "Confirm target and action");
  const preview = [command, ...args].map((s) => /\s/.test(s) ? JSON.stringify(s) : s).join(" ");
  const confirmation = `${summary} · ${o.tool} · ${target} · ${o.action}\n${preview}\n\n${guide}`;
  return Object.freeze({ exe: command, args: Object.freeze(args), guide, confirmation });
}
