// 标准 Linux 命令速查默认清单（按需懒加载，不占首屏解析预算）
export const CSHELL_CMDS = [
  // 文件
  ["ls", "[-l] [dir]", "列目录", "文件"],
  ["cd", "<dir>", "切换目录", "文件"],
  ["pwd", "", "显示当前目录", "文件"],
  ["cat", "<file>", "打印文件内容", "文件"],
  ["less", "<file>", "分页查看文件", "文件"],
  ["head", "<file> [-n 10]", "看前 n 行", "文件"],
  ["tail", "<file> [-n 10]", "看后 n 行", "文件"],
  ["mkdir", "[-p] <dir>", "建目录", "文件"],
  ["rm", "[-rf] <path>", "删除文件/目录", "文件"],
  ["cp", "[-r] <src> <dst>", "复制", "文件"],
  ["mv", "<src> <dst>", "移动 / 改名", "文件"],
  ["touch", "<file>", "建空文件 / 改时间", "文件"],
  ["ln", "-s <target> <link>", "建软链接", "文件"],
  ["find", "<dir> -name '<pat>'", "按名字找文件", "文件"],
  ["stat", "<path>", "看类型 / 大小 / 时间", "文件"],
  ["du", "-sh <dir>", "统计占用", "文件"],
  ["df", "-h", "文件系统占用", "文件"],
  ["tree", "[-L 2] [dir]", "递归列目录（需已安装）", "文件"],
  ["file", "<file>", "猜文件类型", "文件"],
  // 文本
  ["echo", "<text>", "回显 / 重定向", "文本"],
  ["grep", "[-rn] '<pat>' <path>", "搜索文本", "文本"],
  ["sed", "-n '<range>p' <file>", "流编辑", "文本"],
  ["awk", "'{print $1}' <file>", "按列处理", "文本"],
  ["cut", "-d: -f1 <file>", "按分隔符取列", "文本"],
  ["sort", "<file>", "排序", "文本"],
  ["uniq", "-c", "去重（配合 sort）", "文本"],
  ["wc", "-l <file>", "统计行/字/字节", "文本"],
  ["tr", "'a-z' 'A-Z'", "字符替换", "文本"],
  ["diff", "<a> <b>", "比较两个文件", "文本"],
  ["xxd", "<file> | head", "十六进制查看", "文本"],
  // 系统
  ["uname", "-a", "内核 / 架构信息", "系统"],
  ["date", "", "系统时间", "系统"],
  ["uptime", "", "运行时长 / 负载", "系统"],
  ["free", "-h", "内存占用", "系统"],
  ["ps", "aux", "进程列表", "系统"],
  ["top", "-b -n 1", "进程快照", "系统"],
  ["kill", "[-9] <pid>", "结束进程", "系统"],
  ["dmesg", "| tail -n 20", "内核日志", "系统"],
  ["env", "", "环境变量", "系统"],
  ["export", "KEY=value", "设置环境变量", "系统"],
  ["sync", "", "刷写缓存到存储", "系统"],
  ["mount", "", "查看挂载", "系统"],
  ["reboot", "", "重启设备", "系统"],
  ["sleep", "1", "等待 1 秒", "系统"],
  ["which", "<cmd>", "命令路径", "系统"],
  // 网络
  ["ip", "addr", "网卡地址", "网络"],
  ["ifconfig", "", "网卡信息（旧写法）", "网络"],
  ["ping", "-c 4 <host>", "连通性测试", "网络"],
  ["netstat", "-ant", "连接 / 端口", "网络"],
  ["ss", "-ant", "连接 / 端口（新写法）", "网络"],
  ["curl", "-s <url>", "HTTP 请求", "网络"],
  ["wget", "<url>", "下载文件", "网络"],
  ["nc", "-zv <host> <port>", "端口探测", "网络"],
  // 权限
  ["chmod", "755 <path>", "改权限", "权限"],
  ["chown", "root:root <path>", "改属主", "权限"],
  ["id", "", "当前用户 / 组", "权限"],
  ["whoami", "", "当前用户名", "权限"],
  ["sudo", "<cmd>", "提权执行", "权限"],
];

// Serialize immutable snapshots. A rejected write reaches its caller but
// does not poison the next saved revision.
export function createCommandSaver(save) {
  let tail = Promise.resolve();
  return async table => {
    const snapshot = structuredClone(table);
    const job = tail.then(async () => {
      const result = await save(snapshot);
      if (result === false || result?.ok === false) throw new Error(result?.error || "Command table save failed");
      return result;
    });
    tail = job.catch(() => {});
    return job;
  };
}

const pendingFill = new WeakMap();

export function fillCommand(input, text) {
  const before = input.value;
  const start = input.selectionStart, end = input.selectionEnd;
  const token = {};
  const value = String(text ?? "");
  pendingFill.set(input, token);
  const update = next => {
    input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  };
  update(value);
  const cancel = () => { if (pendingFill.get(input) === token) pendingFill.delete(input); };
  input.addEventListener("input", cancel, { once: true });
  return () => {
    if (pendingFill.get(input) !== token || input.value !== value) return false;
    cancel();
    update(before);
    if (start != null && end != null) input.setSelectionRange?.(start, end);
    return true;
  };
}

export async function confirmCommandSend(text, confirm, target = "") {
  const command = String(text ?? "").trim();
  if (!command) return false;
  const power = /(?:^|[\s;&|/('"`])(?:reboot|shutdown|poweroff|halt|restart|(?:tel)?init\s+0)(?:$|[\s;&|)'"`])/i.test(command);
  const modifies = /(?:^|[\s;&|/('"\x60])(?:rm|rmdir|mv|dd|mkfs(?:\.[a-z0-9_-]+)?|chmod|chown|chgrp|truncate|shred|wipefs|fdisk|parted|kill|pkill)(?:$|[\s;&|)'"\x60])/i.test(command);
  if (!power && !modifies) return true;
  if (typeof confirm !== "function") return false;
  const en = globalThis.document?.documentElement?.dataset?.lang === "en";
  const answer = await confirm({
    danger: true,
    title: power ? (en ? "Restart or shut down the target?" : "确认重启或关闭目标设备")
      : (en ? "Send a command that changes the target?" : "确认发送可能修改目标的命令？"),
    text: (target ? (en ? "Send to " : "发送到 ") + target + "\n" : "") +
      (en ? "Check the target and command before sending." : "请核对目标连接和命令，操作可能无法撤销。") + "\n" + command,
    okText: en ? "Send" : "发送",
  });
  return answer === true || answer?.ok === true;
}

export function normalizeQuickHex(text) {
  const raw = String(text ?? "").trim();
  if (!raw || /^,|,$|,\s*,/.test(raw)) throw new Error("HEX · empty byte");
  return raw.split(/[\s,]+/).flatMap(token => {
    const hex = token.replace(/^0x/i, "");
    if (!/^(?:[a-f0-9]{2})+$/i.test(hex)) throw new Error("HEX · " + token);
    return hex.toUpperCase().match(/../g);
  }).join(" ");
}
