import { fitLabel, labelWidth } from "./agent-visualize-layout.js";

const SVG_NS = "http://www.w3.org/2000/svg";

// The live legend is HTML outside the scrollable SVG. Draw its equivalent
// only in the exported clone, below the entire original viewBox and caption.
const exportLegends = new WeakMap();

export function setExportLegend(svg, items, color) {
  exportLegends.set(svg, items.map(item => ({ name: String(item.name), fill: color(item.color) })));
}

function appendExportLegend(clone, vb, items, foreground) {
  if (!items?.length) return;
  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "agviz-export-legend");
  const margin = 14;
  const start = vb.minX + margin;
  const end = vb.minX + vb.width - margin;
  const size = 12;
  let x = start;
  let y = vb.minY + vb.height + 18;
  for (const item of items) {
    const name = fitLabel(item.name, end - start - 18, size);
    const width = labelWidth(name, size) + 18;
    if (x > start && x + width > end) {
      x = start;
      y += 22;
    }
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", x + 5);
    dot.setAttribute("cy", y - 4);
    dot.setAttribute("r", 5);
    dot.setAttribute("fill", item.fill);
    const label = document.createElementNS(SVG_NS, "text");
    label.setAttribute("x", x + 16);
    label.setAttribute("y", y);
    label.setAttribute("fill", foreground);
    label.setAttribute("font-size", size);
    label.setAttribute("aria-label", item.name);
    label.textContent = name;
    group.append(dot, label);
    x += width + 15;
  }
  clone.appendChild(group);
  vb.height = y + margin - vb.minY;
  clone.setAttribute("viewBox", [vb.minX, vb.minY, vb.width, vb.height].join(" "));
}

export const ALLOWED_SVG_TAGS = new Map([
  ["svg", "svg"],
  ["g", "g"],
  ["defs", "defs"],
  ["title", "title"],
  ["desc", "desc"],
  ["symbol", "symbol"],
  ["use", "use"],
  ["clippath", "clipPath"],
  ["mask", "mask"],
  ["pattern", "pattern"],
  ["marker", "marker"],
  ["lineargradient", "linearGradient"],
  ["radialgradient", "radialGradient"],
  ["stop", "stop"],
  ["rect", "rect"],
  ["circle", "circle"],
  ["ellipse", "ellipse"],
  ["line", "line"],
  ["polyline", "polyline"],
  ["polygon", "polygon"],
  ["path", "path"],
  ["text", "text"],
  ["tspan", "tspan"],
]);

const ALLOWED_SVG_ATTRS = new Map([
  ["viewbox", "viewBox"],
  ["preserveaspectratio", "preserveAspectRatio"],
  ["width", "width"],
  ["height", "height"],
  ["id", "id"],
  ["class", "class"],
  ["x", "x"],
  ["y", "y"],
  ["x1", "x1"],
  ["y1", "y1"],
  ["x2", "x2"],
  ["y2", "y2"],
  ["cx", "cx"],
  ["cy", "cy"],
  ["r", "r"],
  ["rx", "rx"],
  ["ry", "ry"],
  ["d", "d"],
  ["points", "points"],
  ["transform", "transform"],
  ["transform-origin", "transform-origin"],
  ["fill", "fill"],
  ["fill-opacity", "fill-opacity"],
  ["fill-rule", "fill-rule"],
  ["stroke", "stroke"],
  ["stroke-width", "stroke-width"],
  ["stroke-opacity", "stroke-opacity"],
  ["stroke-dasharray", "stroke-dasharray"],
  ["stroke-dashoffset", "stroke-dashoffset"],
  ["stroke-linecap", "stroke-linecap"],
  ["stroke-linejoin", "stroke-linejoin"],
  ["stroke-miterlimit", "stroke-miterlimit"],
  ["opacity", "opacity"],
  ["color", "color"],
  ["vector-effect", "vector-effect"],
  ["paint-order", "paint-order"],
  ["font-family", "font-family"],
  ["font-size", "font-size"],
  ["font-weight", "font-weight"],
  ["font-style", "font-style"],
  ["text-anchor", "text-anchor"],
  ["dominant-baseline", "dominant-baseline"],
  ["alignment-baseline", "alignment-baseline"],
  ["letter-spacing", "letter-spacing"],
  ["dx", "dx"],
  ["dy", "dy"],
  ["rotate", "rotate"],
  ["textlength", "textLength"],
  ["lengthadjust", "lengthAdjust"],
  ["offset", "offset"],
  ["stop-color", "stop-color"],
  ["stop-opacity", "stop-opacity"],
  ["gradientunits", "gradientUnits"],
  ["gradienttransform", "gradientTransform"],
  ["spreadmethod", "spreadMethod"],
  ["fx", "fx"],
  ["fy", "fy"],
  ["fr", "fr"],
  ["markerwidth", "markerWidth"],
  ["markerheight", "markerHeight"],
  ["refx", "refX"],
  ["refy", "refY"],
  ["orient", "orient"],
  ["markerunits", "markerUnits"],
  ["marker-start", "marker-start"],
  ["marker-mid", "marker-mid"],
  ["marker-end", "marker-end"],
  ["clip-path", "clip-path"],
  ["clip-rule", "clip-rule"],
  ["clippathunits", "clipPathUnits"],
  ["mask", "mask"],
  ["maskunits", "maskUnits"],
  ["maskcontentunits", "maskContentUnits"],
  ["patternunits", "patternUnits"],
  ["patterncontentunits", "patternContentUnits"],
  ["patterntransform", "patternTransform"],
  ["role", "role"],
  ["aria-label", "aria-label"],
  ["aria-hidden", "aria-hidden"],
  ["style", "style"],
  ["href", "href"],
  ["xlink:href", "href"],
]);

const URL_REF_ATTRS = new Set([
  "fill", "stroke", "clip-path", "mask", "marker-start", "marker-mid", "marker-end",
]);

const HREF_ALLOWED_TAGS = new Set([
  "use", "linearGradient", "radialGradient", "pattern",
]);

const ALLOWED_STYLE_PROPS = new Set([
  "fill", "fill-opacity", "fill-rule",
  "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray", "stroke-dashoffset",
  "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
  "opacity", "color", "vector-effect", "paint-order",
  "font-family", "font-size", "font-weight", "font-style",
  "text-anchor", "dominant-baseline", "alignment-baseline", "letter-spacing",
]);

const UNSAFE_VALUE_RE = /javascript\s*:|vbscript\s*:|data\s*:|expression\s*\(|@import|behavior\s*:|binding\s*:|\\[0-9a-f]/i;
const LOCAL_URL_RE = /^\s*url\(\s*['"]?#([A-Za-z_][\w:.-]*)['"]?\s*\)(?:\s+(none|#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}))?\s*$/i;
const LOCAL_HREF_RE = /^\s*#([A-Za-z_][\w:.-]*)\s*$/;
const SAFE_ID_RE = /^[A-Za-z_][\w:.-]*$/;

let svgScopeSeq = 0;

export function nextSvgScopePrefix() {
  svgScopeSeq += 1;
  return `agv${svgScopeSeq}_`;
}

export function sanitizeUrlRef(value, scopePrefix = "") {
  const raw = String(value ?? "").trim();
  if (!raw || UNSAFE_VALUE_RE.test(raw)) return null;
  if (/url\s*\(/i.test(raw)) {
    const m = LOCAL_URL_RE.exec(raw);
    if (!m) return null;
    return m[2] ? `url(#${scopePrefix}${m[1]}) ${m[2]}` : `url(#${scopePrefix}${m[1]})`;
  }
  if (/https?:|\/\//i.test(raw)) return null;
  return raw;
}

export function sanitizeHref(value, scopePrefix = "") {
  const raw = String(value ?? "").trim();
  if (!raw || UNSAFE_VALUE_RE.test(raw)) return null;
  const m = LOCAL_HREF_RE.exec(raw);
  if (!m) return null;
  return `#${scopePrefix}${m[1]}`;
}

export function sanitizeStyleAttr(rawStyle, scopePrefix = "") {
  const src = String(rawStyle ?? "").trim();
  if (!src) return "";
  const out = [];
  for (const decl of src.split(";")) {
    const idx = decl.indexOf(":");
    if (idx <= 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    let val = decl.slice(idx + 1).trim();
    if (!ALLOWED_STYLE_PROPS.has(prop) || !val) continue;
    if (UNSAFE_VALUE_RE.test(val) || /https?:|\/\//i.test(val)) continue;
    if (/url\s*\(/i.test(val)) {
      const m = LOCAL_URL_RE.exec(val);
      if (!m) continue;
      val = `url(#${scopePrefix}${m[1]})`;
    }
    out.push(`${prop}:${val}`);
  }
  return out.join(";");
}

function stripProlog(markup) {
  let out = String(markup ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .trim();
  if (/\bxlink:href\s*=/i.test(out) && !/xmlns:xlink\s*=/i.test(out)) {
    out = out.replace(/<svg(\s|>)/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"$1');
  }
  return out;
}

function parseNumericDim(val) {
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*$/i.exec(String(val || ""));
  return m ? Number(m[1]) : null;
}

export function parseViewBox(rawViewBox, rawWidth, rawHeight) {
  const nums = String(rawViewBox || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
    return {
      minX: nums[0],
      minY: nums[1],
      width: nums[2],
      height: nums[3],
      text: `${nums[0]} ${nums[1]} ${nums[2]} ${nums[3]}`,
    };
  }
  const w = parseNumericDim(rawWidth) || 640;
  const h = parseNumericDim(rawHeight) || 360;
  return { minX: 0, minY: 0, width: w, height: h, text: `0 0 ${w} ${h}` };
}

function sanitizeNode(sourceNode, doc, scopePrefix, depth = 0) {
  if (depth > 48) return null;
  if (sourceNode.nodeType === 3) {
    return doc.createTextNode(sourceNode.nodeValue || "");
  }
  if (sourceNode.nodeType !== 1) return null;
  const lower = String(sourceNode.localName || sourceNode.tagName || "").toLowerCase();
  const canonicalTag = ALLOWED_SVG_TAGS.get(lower);
  if (!canonicalTag) return null;

  const clean = doc.createElementNS(SVG_NS, canonicalTag);
  const attrs = sourceNode.attributes ? Array.from(sourceNode.attributes) : [];
  for (const attr of attrs) {
    const rawName = String(attr.name || "").toLowerCase();
    if (!rawName || rawName.startsWith("on") || rawName.startsWith("xmlns")) continue;
    const canonicalAttr = ALLOWED_SVG_ATTRS.get(rawName);
    if (!canonicalAttr) continue;
    const rawValue = String(attr.value ?? "");

    if (canonicalAttr === "id") {
      const trimmed = rawValue.trim();
      if (SAFE_ID_RE.test(trimmed)) clean.setAttribute("id", `${scopePrefix}${trimmed}`);
      continue;
    }
    if (canonicalAttr === "href") {
      if (!HREF_ALLOWED_TAGS.has(canonicalTag)) continue;
      const safeHref = sanitizeHref(rawValue, scopePrefix);
      if (safeHref) clean.setAttribute("href", safeHref);
      continue;
    }
    if (canonicalAttr === "style") {
      const safeStyle = sanitizeStyleAttr(rawValue, scopePrefix);
      if (safeStyle) clean.setAttribute("style", safeStyle);
      continue;
    }
    if (URL_REF_ATTRS.has(canonicalAttr)) {
      const safeRef = sanitizeUrlRef(rawValue, scopePrefix);
      if (safeRef) clean.setAttribute(canonicalAttr, safeRef);
      continue;
    }
    if (canonicalAttr === "class") {
      const safeClass = rawValue
        .split(/\s+/)
        .filter((token) => /^[A-Za-z_][\w-]*$/.test(token))
        .join(" ");
      if (safeClass) clean.setAttribute("class", safeClass);
      continue;
    }
    if (UNSAFE_VALUE_RE.test(rawValue)) continue;
    clean.setAttribute(canonicalAttr, rawValue);
  }

  for (const child of Array.from(sourceNode.childNodes || [])) {
    const cleanChild = sanitizeNode(child, doc, scopePrefix, depth + 1);
    if (cleanChild) clean.appendChild(cleanChild);
  }
  return clean;
}

export function sanitizeSvgToElement(rawSvg, { doc = document, title = "", maxHeight = 640 } = {}) {
  const cleaned = stripProlog(rawSvg);
  if (!cleaned || !/<svg[\s>]/i.test(cleaned)) {
    throw new Error("SVG 内容缺少 <svg> 根节点");
  }
  const parser = new DOMParser();
  const parsed = parser.parseFromString(cleaned, "image/svg+xml");
  const parseError = parsed.querySelector("parsererror");
  if (parseError) {
    const reason = (parseError.textContent || "XML 解析失败").trim().slice(0, 140);
    throw new Error(`SVG 语法错误：${reason}`);
  }
  const root = parsed.documentElement;
  if (!root || String(root.localName || root.tagName || "").toLowerCase() !== "svg") {
    throw new Error("SVG 根节点必须是 <svg>");
  }

  const scopePrefix = nextSvgScopePrefix();
  const safeRoot = sanitizeNode(root, doc, scopePrefix, 0);
  if (!safeRoot) throw new Error("SVG 内容被安全规则过滤为空");

  const vb = parseViewBox(
    safeRoot.getAttribute("viewBox"),
    safeRoot.getAttribute("width"),
    safeRoot.getAttribute("height"),
  );
  safeRoot.setAttribute("viewBox", vb.text);
  safeRoot.removeAttribute("width");
  safeRoot.removeAttribute("height");
  safeRoot.setAttribute("preserveAspectRatio", safeRoot.getAttribute("preserveAspectRatio") || "xMidYMid meet");
  safeRoot.setAttribute("role", "img");
  if (title && !safeRoot.getAttribute("aria-label")) {
    safeRoot.setAttribute("aria-label", title);
  }
  const existingClass = safeRoot.getAttribute("class");
  safeRoot.setAttribute("class", existingClass ? `${existingClass} agviz-svg-root` : "agviz-svg-root");
  if (maxHeight && Number.isFinite(maxHeight)) {
    safeRoot.style.maxHeight = `${Math.max(160, Math.min(820, maxHeight))}px`;
  }
  return { svg: safeRoot, viewBox: vb, scopePrefix };
}

export function serializeSvgForExport(svgEl) {
  const clone = svgEl.cloneNode(true);
  clone.setAttribute("xmlns", SVG_NS);
  // Keep allowed presentation properties from author SVGs, never viewport
  // sizing from the interactive stage or the transient hover crosshair.
  const style = sanitizeStyleAttr(clone.getAttribute("style") || "");
  if (style) clone.setAttribute("style", style);
  else clone.removeAttribute("style");
  clone.querySelectorAll("[data-agviz-overlay]").forEach(node => node.remove());
  for (const node of [clone, ...clone.querySelectorAll("[data-viz-tip]")]) {
    const label = node.getAttribute("data-viz-tip") || node.getAttribute("aria-label");
    if (label && ![...node.children].some(child => child.localName === "title")) {
      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = label;
      node.insertBefore(title, node.firstChild || null);
    }
    node.removeAttribute("data-viz-tip");
  }

  const styles = typeof document !== "undefined" && typeof getComputedStyle === "function"
    ? getComputedStyle(document.documentElement)
    : null;
  const readVar = (name, fallback) => {
    const val = styles?.getPropertyValue(name)?.trim();
    return val || fallback;
  };
  const bg = "hsl(" + readVar("--background", "214 25% 13%") + ")";
  const fg = `hsl(${readVar("--foreground", "214 38% 96%")})`;
  const muted = `hsl(${readVar("--muted-foreground", "217 16% 72%")})`;
  const fontUi = readVar("--font-ui", "system-ui, sans-serif");
  const fontMono = readVar("--font-mono", "ui-monospace, monospace");

  const cssVars = [
    "--background", "--foreground", "--card", "--primary", "--secondary",
    "--muted", "--muted-foreground", "--accent", "--destructive", "--success",
    "--warning", "--border", "--surface-0", "--surface-1", "--surface-2",
    "--surface-3", "--surface-line", "--font-ui", "--font-mono",
  ]
    .map((name) => {
      const v = styles?.getPropertyValue(name)?.trim();
      return v ? `${name}:${v};` : "";
    })
    .filter(Boolean)
    .join("");

  const exportStyle = document.createElementNS(SVG_NS, "style");
  exportStyle.textContent = [
    `svg{${cssVars}background:${bg};color:${fg};font-family:${fontUi};}`,
    `.agviz-grid{stroke:${muted};stroke-opacity:0.18;stroke-width:1;}`,
    `.agviz-axis{stroke:${muted};stroke-opacity:0.38;stroke-width:1;}`,
    `.agviz-tick,.agviz-label{fill:${muted};font-family:${fontUi};font-size:10.5px;}`,
    `.agviz-value{fill:${fg};font-family:${fontUi};font-size:10.5px;}`,
    `.agviz-pt-label,.agviz-pin-txt{fill:${fg};font-family:${fontMono};}`,
    `.agviz-pin-txt{fill-opacity:.88;font-variant-numeric:tabular-nums;}`,
    `.agviz-pin-txt.is-highlight{fill:${fg};fill-opacity:1;font-weight:750;}`,
    `.agviz-pt-label{font-size:9.5px;}.agviz-pin-txt.is-pin1{fill:hsl(var(--primary));font-weight:700;}`,
    `.agviz-ic-shell{fill:${readVar("--surface-2", "#222b38")};stroke:${muted};stroke-width:1.4;}`,
    `.agviz-ic-inner{fill:none;stroke:${muted};stroke-opacity:0.25;stroke-width:0.9;}`,
    `.agviz-ic-ep{fill:${muted};fill-opacity:0.16;stroke:${muted};stroke-opacity:0.5;stroke-dasharray:4 3;stroke-width:1;}`,
    `.agviz-ic-title{fill:${fg};font-family:${fontUi};font-weight:650;}`,
    `.agviz-ic-sub,.agviz-dim-text{fill:${muted};font-family:${fontMono};font-size:10px;}`,
    `.agviz-dim-line{stroke:${muted};stroke-opacity:0.55;stroke-width:0.9;}`,
    `.agviz-bga-lbl{fill:${bg};font-family:${fontMono};font-weight:600;}`,
    `.agviz-bf-bit,.agviz-bf-meta{fill:${muted};font-family:${fontMono};font-size:10px;}`,
    `.agviz-bf-name,.agviz-timing-name,.agviz-timing-data{fill:${fg};font-family:${fontMono};font-size:11px;font-weight:600;}`,
    `.agviz-bf-name.is-res{fill:${muted};font-weight:400;}`,
    `.agviz-timing-grid{stroke:${muted};stroke-opacity:0.18;stroke-dasharray:3 3;stroke-width:1;}`,
    `.agviz-timing-group{fill:${muted};font-family:${fontUi};font-size:10.5px;font-weight:600;}`,
  ].join("");
  clone.insertBefore(exportStyle, clone.firstChild);

  const vb = parseViewBox(clone.getAttribute("viewBox"), clone.getAttribute("width"), clone.getAttribute("height"));
  appendExportLegend(clone, vb, exportLegends.get(svgEl), fg);
  clone.setAttribute("width", String(Math.max(1, Math.ceil(vb.width))));
  clone.setAttribute("height", String(Math.max(1, Math.ceil(vb.height))));
  return new XMLSerializer().serializeToString(clone);
}
