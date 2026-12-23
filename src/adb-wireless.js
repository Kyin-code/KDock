function adbPort(value) {
  const raw = String(value ?? "");
  if (!/^[0-9]{1,5}$/.test(raw)) return 0;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : 0;
}

export function isAdbPairCode(code) {
  return typeof code === "string" && /^[0-9]{6}$/.test(code);
}

export function parseAdbMdns(list) {
  const out = [];
  for (const raw of (list || [])) {
    const match = /^(.+?)\s+_(adb(?:-tls-connect|-tls-pairing)?)\._tcp\.?\s+([0-9.]+):(\d+)$/.exec(String(raw).trim());
    if (!match || !adbPort(match[4])) continue;
    out.push({
      name: match[1].replace(/\s+\(\d+\)$/, ""),
      kind: match[2],
      host: match[3],
      port: Number(match[4]),
    });
  }
  return out;
}

export function pairGuidFromText(text) {
  return (/\[guid=([^\]]+)\]/.exec(String(text || "")) || [])[1] || "";
}

export function normalizeAdbAddress(raw, port = null) {
  const value = String(raw || "").trim();
  if (!value) return { host: "", port: 0, target: "" };
  // A malformed inline port is an error even if a separate default exists.
  // IPv6 endpoints must use brackets so the trailing group is never a port.
  const match = /^(\[[0-9a-f:.]+\]|[^\s:\[\]\/\\@?#\x00-\x1f]+)(?::([^:]*))?$/i.exec(value);
  if (!match || match[1].startsWith("-")) return { host: "", port: 0, target: "" };
  const host = match[1];
  const parsed = adbPort(match[2] ?? port);
  return { host, port: parsed, target: parsed ? `${host}:${parsed}` : "" };
}

export function findAdbConnectService(services, { guid = "", host = "" } = {}) {
  const connectable = (services || []).filter(
    (service) => service.kind === "adb-tls-connect" || service.kind === "adb",
  );
  const byGuid = guid
    ? connectable.find((service) => service.name === guid)
    : null;
  if (byGuid) return byGuid;
  const normalizedHost = String(host || "").trim();
  if (!normalizedHost) return null;
  return connectable.find((service) => service.host === normalizedHost) || null;
}
