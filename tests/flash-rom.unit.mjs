import assert from "node:assert/strict";
import {
  FLASH_ROM_TOOLS,
  flashToolUi,
  isFlashRomTool,
  isSerialRomTool,
  prepareRomFlash,
} from "../src/flash-rom.js";

assert.equal(isFlashRomTool("stm32dfu"), true);
assert.equal(isFlashRomTool("stm32uart"), true);
assert.equal(isFlashRomTool("esprom"), true);
assert.equal(isFlashRomTool("openocd"), false);
assert.equal(isSerialRomTool("stm32uart"), true);
assert.equal(isSerialRomTool("esprom"), true);
assert.equal(isSerialRomTool("stm32dfu"), false);
assert.deepEqual(flashToolUi("stm32dfu"), {
  rom: true,
  serialRom: false,
  dfu: true,
  kdockOta: false,
  probe: false,
});
assert.deepEqual(flashToolUi("openocd"), {
  rom: false,
  serialRom: false,
  dfu: false,
  kdockOta: false,
  probe: true,
});

assert.deepEqual(
  FLASH_ROM_TOOLS.stm32dfu.mk({
    tool: "stm32dfu",
    action: "flash",
    file: "D:\\fw\\app.hex",
  }),
  ["-c", "port=USB1", "-w", "D:\\fw\\app.hex", "-v", "-rst"],
);

assert.deepEqual(
  FLASH_ROM_TOOLS.stm32uart.mk({
    tool: "stm32uart",
    action: "flash",
    file: "D:\\fw\\app.bin",
    port: "COM5",
    addr: "0x08000000",
  }),
  ["-c", "port=COM5", "P=EVEN", "-w", "D:\\fw\\app.bin", "0x08000000", "-v", "-rst"],
);

assert.deepEqual(
  FLASH_ROM_TOOLS.stm32uart.mk({
    tool: "stm32uart",
    action: "flash",
    file: "D:\\fw\\app.bin",
    port: "COM5",
    baud: 230400,
    addr: "0x08000000",
  }),
  ["-c", "port=COM5", "br=230400", "P=EVEN", "-w", "D:\\fw\\app.bin", "0x08000000", "-v", "-rst"],
);

assert.deepEqual(
  FLASH_ROM_TOOLS.esprom.mk({
    tool: "esprom",
    action: "flash",
    file: "D:\\fw\\merged.bin",
    port: "COM7",
    baud: 460800,
    addr: "0x0",
  }),
  ["--port", "COM7", "--baud", "460800", "write_flash", "0x0", "D:\\fw\\merged.bin"],
);

assert.deepEqual(
  FLASH_ROM_TOOLS.esprom.mk({
    tool: "esprom",
    action: "erase",
    port: "COM7",
    baud: 115200,
  }),
  ["--port", "COM7", "--baud", "115200", "erase_flash"],
);

assert.throws(
  () => FLASH_ROM_TOOLS.stm32uart.mk({
    tool: "stm32uart",
    action: "flash",
    file: "D:\\fw\\app.bin",
    port: "",
  }),
  /需要选择串口/,
);

assert.throws(
  () => FLASH_ROM_TOOLS.esprom.mk({
    tool: "esprom",
    action: "flash",
    file: "D:\\fw\\app.hex",
    port: "COM7",
  }),
  /只接受 \.bin/,
);

const dfu = prepareRomFlash({
  tool: "stm32dfu", action: "flash", dfuPort: "usb3", file: "my app.hex", resetAfter: false,
});
assert.deepEqual(dfu.args, ["-c", "port=USB3", "-w", "my app.hex", "-v"]);
assert.match(dfu.confirmation, /USB3.*flash/);
assert.match(dfu.confirmation, /BOOT0.*NRST/);
assert.ok(Object.isFrozen(dfu.args));
assert.throws(() => prepareRomFlash({ tool: "stm32dfu", action: "erase", dfuPort: "COM4" }), /DFU/);
assert.deepEqual(FLASH_ROM_TOOLS.stm32dfu.mk({ tool: "stm32dfu", action: "erase", port: "USB2", resetAfter: false }),
  ["-c", "port=USB2", "-e", "all"]);
const serial = { tool: "stm32uart", action: "verify", file: "firmware.bin", port: "COM4" };
assert.throws(() => prepareRomFlash(serial, { occupiedPorts: ["com4"] }), /COM4.*断开/);
assert.ok(prepareRomFlash(serial).args.includes("P=EVEN"));
assert.ok(prepareRomFlash({ ...serial, addr: 0 }).args.includes("0"));
assert.throws(() => prepareRomFlash({ ...serial, extra: "-c port=COM8" }), /附加参数/);
assert.throws(() => prepareRomFlash({ ...serial, extra: "-e all" }), /附加参数/);
assert.ok(prepareRomFlash({ ...serial, parity: "NONE" }).args.includes("P=NONE"));
const esp = {
  tool: "esprom", action: "flash", port: "COM6",
  images: [{ file: "boot.bin", addr: "0x1000" }, { file: "my app.bin", addr: "0x10000" }],
};
const plan = prepareRomFlash(esp, { esptoolAvailable: false });
assert.equal(plan.exe, "python");
assert.deepEqual(plan.args, ["-m", "esptool", "--port", "COM6", "--baud", "460800", "write_flash",
  "0x1000", "boot.bin", "0x10000", "my app.bin"]);
assert.match(plan.guide, /IO0.*EN/);
assert.throws(() => prepareRomFlash({ ...esp, extra: "--port=COM5" }), /附加参数/);
assert.throws(() => prepareRomFlash({ ...esp, extra: "-pCOM5" }), /附加参数/);
assert.throws(() => prepareRomFlash({ ...esp, images: {} }), /镜像列表/);
assert.match(prepareRomFlash({ ...esp, extra: "--flash_size detect" }).confirmation, /--flash_size detect/);
for (const extra of ["4096 b.bin", "0x1000 b.bin", "--flash_size 4MB 0x2000 x.hex",
  "--flash_size", "--flash_size detect --flash-size 8MB", "--flash_size 4096 b.bin", "--flash_mode foo",
  "--flash_freq --flash_mode", "--flash_size=detect=x", "@args.txt", "--force"]) {
  assert.throws(() => prepareRomFlash({ ...esp, extra }), /附加参数/, extra);
}
assert.deepEqual(prepareRomFlash({ ...esp, extra: "--flash_size detect -fm dio --flash-freq=40m" }).args.slice(-6),
  ["--flash_size", "detect", "-fm", "dio", "--flash-freq", "40m"]);
assert.throws(() => prepareRomFlash({ ...esp, action: "erase", extra: "--flash_size detect" }), /附加参数/);
for (const extra of ["P=ODD", "p=NONE", "-vb 2 P=EVEN", "-vb 0", "-vb", "br=1", "--verbosity 1 -vb 2"]) {
  assert.throws(() => prepareRomFlash({ ...serial, extra }), /附加参数/, extra);
}
assert.deepEqual(prepareRomFlash({ ...serial, extra: "-vb 2" }).args.slice(-2), ["-vb", "2"]);
assert.match(plan.confirmation, /0x10000 "my app.bin"/);
assert.equal(prepareRomFlash(esp, { esptoolAvailable: false, exe: "custom.exe" }).exe, "custom.exe");
assert.throws(() => prepareRomFlash({ ...esp, images: [esp.images[0], { file: "x.bin", addr: 4096 }] }), /重复/);
assert.throws(() => prepareRomFlash({ ...esp, images: [{ file: "part.bin" }] }), /偏移/);
assert.throws(() => prepareRomFlash({ ...esp, images: [{ file: "part.bin", addr: "-1" }] }), /偏移/);

for (const plan of [serial, esp]) {
  for (const baud of [0, "0", NaN, -1, "115200.5", "1e3", Infinity]) {
    assert.throws(() => prepareRomFlash({ ...plan, baud }), /波特率/);
  }
  for (const port of [" COM2", "COM2 ", "COM 2", "--port", "COM\t5", "COM\n5", "COM\u00805", "COM\u00855", "COM\u009f5"]) {
    assert.throws(() => prepareRomFlash({ ...plan, port }), /端口/);
  }
  for (const file of ["--erase.bin", " a.bin", "a.bin ", "a\tb.bin", "a\nb.bin", "\0a.bin", "a\u0085b.bin"]) {
    assert.throws(() => prepareRomFlash({ ...plan, file, images: undefined }), /文件/);
  }
}
assert.throws(() => prepareRomFlash({ ...esp, images: [{ addr: 0, file: "-p.bin" }] }), /文件/);
assert.throws(() => prepareRomFlash({ tool: "stm32dfu", action: "erase", dfuPort: "USB1 " }), /端口/);

console.log(JSON.stringify({
  ok: true,
  tools: [...Object.keys(FLASH_ROM_TOOLS)],
  checked: ["stm32dfu", "stm32uart", "esprom", "validation"],
}, null, 2));
