// White Capsule MCP server — Snail32.
// Read-only, no auth, stores nothing, logs nothing (clean-book rule).
// Source of truth: the 4 Core MD documents in space/snail32/capsules/
// (datasheet, pinout, SDK quickstart, reference designs). Data lives in
// D1 (database `white-capsule`), imported from those documents by
// src/import-to-d1.mjs; D1 is a derived read copy of the documents.
//
// Transport: Streamable HTTP, protocol 2025-06-18. Hand-rolled JSON-RPC,
// same shape as devices-control-worker (no SDK, no dependencies).

const CAPSULE_VERSION = "0.5.0";
const SERVER_NAME = "white-capsule";
const PROTOCOL_VERSION = "2025-06-18";
const HSTS = "max-age=31536000; includeSubDomains";

// Initialize instructions are built at request time from D1 meta
// 'example_questions', imported from space/snail32/example-questions.md —
// that .md is the only copy; there is no JS duplicate to keep in step.

const TOPICS = [
  { id: "datasheet", description: "Snail32 datasheet — spec tables vs the ESP32-S3 reference, head-to-head comparison, certifications, ordering information." },
  { id: "pinout", description: "Reference pin map (ESP32-S3-WROOM-1, verified) with the Snail32 position per pin, strapping pins, and the drop-in question." },
  { id: "sdk", description: "SDK quickstart — the real ESP-IDF flow on ESP32-S3 and the Snail32 position at each step, including porting." },
  { id: "reference-designs", description: "Five concept reference designs adapted from real ESP32 applications, with their Snail32 TBD blockers." },
  { id: "docs", description: "The capsule's document manifest — the 4 Core documents and their status." },
];

const DOC_IDS = ["datasheet", "pinout", "sdk", "reference-designs", "docs"];

const MCP_TOOLS = [
  {
    name: "capsule_topics",
    description: "List the capsule's sections.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "capsule_search",
    description: "Search the capsule's Core documents by text. Returns matching table facts and document passages, each with doc and section.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "Text to search for." },
        topics: { type: "array", items: { type: "string" }, description: "Optional doc filter: datasheet, pinout, sdk, reference-designs." },
        limit: { type: "integer", description: "Max results, 1-10, default 5." },
      },
      required: ["query"],
    },
  },
  {
    name: "capsule_get",
    description: "Return a Core document (or one section of it) as markdown, with the section's parsed table facts. doc_id 'docs' returns the document manifest.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        doc_id: { type: "string", description: "datasheet, pinout, sdk, reference-designs, or docs." },
        section: { type: "string", description: "Optional: part of a section title within the document, e.g. 'Power' or 'Head-to-head'." },
      },
      required: ["doc_id"],
    },
  },
  {
    name: "capsule_compare",
    description: "Head-to-head rows vs the ESP32-S3 baseline, from the datasheet's comparison table — with verdicts and migration notes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        dimension: { type: "string", description: "Optional single dimension, e.g. 'ADC'." },
      },
    },
  },
  {
    name: "capsule_checkout",
    description: "Ordering information from the datasheet: price ladder, MOQ, lead time, samples — all targets or TBD, not quotes.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store", "strict-transport-security": HSTS } });
}
function rpcResult(id, result) {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "strict-transport-security": HSTS } });
}
function rpcError(id, code, message) {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { headers: { "strict-transport-security": HSTS } });
}
function toolResult(value, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  };
}

function requireDb(env) {
  if (!env.DB) throw new Error("D1 database is not bound");
  return env.DB;
}
async function qAll(db, sql, params = []) {
  const { results } = await db.prepare(sql).bind(...params).all();
  return results ?? [];
}
async function qMeta(db, key) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}
function escLike(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
function likePattern(query) {
  return `%${escLike(query)}%`;
}
function snippet(body, query, width = 220) {
  const flat = String(body).replace(/\s+/g, " ");
  const i = flat.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return flat.slice(0, width);
  const start = Math.max(0, i - Math.floor(width / 3));
  return (start > 0 ? "…" : "") + flat.slice(start, start + width) + (start + width < flat.length ? "…" : "");
}

async function capsuleSearch(args, env) {
  const db = requireDb(env);
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  if (!query) return toolResult({ error: "query is required." }, true);
  const limit = Math.min(10, Math.max(1, Number.isInteger(args?.limit) ? args.limit : 5));
  const wanted = Array.isArray(args?.topics) && args.topics.length > 0
    ? new Set(args.topics.map(String).filter((t) => DOC_IDS.includes(t) && t !== "docs"))
    : null;
  const pat = likePattern(query);
  const matches = [];

  const factRows = await qAll(db,
    `SELECT doc, section, item, "reference", snail32, status, note FROM fact_rows WHERE item LIKE ? ESCAPE '\\' OR "reference" LIKE ? ESCAPE '\\' OR snail32 LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' LIMIT 50`,
    [pat, pat, pat, pat]);
  for (const r of factRows) {
    if (wanted && !wanted.has(r.doc)) continue;
    matches.push({ kind: "fact", doc: r.doc, section: r.section, item: r.item, reference: r.reference, snail32: r.snail32, status: r.status, note: r.note, capsule_version: CAPSULE_VERSION });
  }
  const sectionRows = await qAll(db,
    "SELECT doc, title, body FROM doc_sections WHERE body LIKE ? ESCAPE '\\' LIMIT 50",
    [pat]);
  for (const r of sectionRows) {
    if (wanted && !wanted.has(r.doc)) continue;
    matches.push({ kind: "passage", doc: r.doc, section: r.title, snippet: snippet(r.body, query), capsule_version: CAPSULE_VERSION });
  }
  return toolResult({ query, matches: matches.slice(0, limit) });
}

async function capsuleGet(args, env) {
  const db = requireDb(env);
  const docId = typeof args?.doc_id === "string" ? args.doc_id : "";
  if (docId === "docs") {
    const rows = await qAll(db, "SELECT file, kind, status, note FROM docs ORDER BY file", []);
    return toolResult({ doc_id: "docs", capsule_version: CAPSULE_VERSION, docs: rows.map((r) => ({ file: r.file, kind: r.kind, status: r.status, note: r.note })) });
  }
  if (!DOC_IDS.includes(docId)) {
    return toolResult({ error: `Unknown doc_id: ${docId} (${DOC_IDS.join(", ")})` }, true);
  }
  const sections = await qAll(db, "SELECT idx, title, body FROM doc_sections WHERE doc = ? ORDER BY idx", [docId]);
  const sectionArg = typeof args?.section === "string" && args.section ? args.section : null;
  let picked = sections;
  if (sectionArg) {
    const hit = sections.find((s) => s.title.toLowerCase().includes(sectionArg.toLowerCase()));
    if (!hit) return toolResult({ error: `Unknown section in ${docId}: ${sectionArg} (sections: ${sections.map((s) => s.title).join(" · ")})` }, true);
    picked = [hit];
  }
  const facts = await qAll(db, `SELECT section, item, "reference", snail32, status, note FROM fact_rows WHERE doc = ? ORDER BY rowid`, [docId]);
  const pickedTitles = new Set(picked.map((s) => s.title));
  return toolResult({
    doc_id: docId,
    section: sectionArg,
    capsule_version: CAPSULE_VERSION,
    sections: picked.map((s) => ({ title: s.title, markdown: s.body })),
    facts: facts
      .filter((f) => pickedTitles.has(f.section))
      .map((f) => ({ section: f.section, item: f.item, reference: f.reference, snail32: f.snail32, status: f.status, note: f.note })),
  });
}

async function capsuleCompare(args, env) {
  const db = requireDb(env);
  const dimension = typeof args?.dimension === "string" && args.dimension ? args.dimension : null;
  const rows = await qAll(db,
    `SELECT item, "reference", snail32, status, note FROM fact_rows WHERE doc = 'datasheet' AND section LIKE '%Head-to-head%' ORDER BY rowid`, []);
  const picked = dimension
    ? rows.filter((r) => r.item.toLowerCase() === dimension.toLowerCase())
    : rows;
  if (dimension && picked.length === 0) return toolResult({ error: `Unknown dimension: ${dimension}` }, true);
  return toolResult({
    capsule_version: CAPSULE_VERSION,
    baseline: { product: await qMeta(db, "baseline_product"), source: await qMeta(db, "baseline_source") },
    rows: picked.map((r) => ({ dimension: r.item, baseline: { value: r.reference }, snail32: { value: r.snail32, status: r.status }, note: r.note })),
  });
}

async function capsuleCheckout(args, env) {
  const db = requireDb(env);
  const rows = await qAll(db,
    `SELECT item, snail32, status, note FROM fact_rows WHERE doc = 'datasheet' AND section LIKE '%Ordering%' ORDER BY rowid`, []);
  const pricing = [];
  const entries = [];
  for (const r of rows) {
    if (r.item.startsWith("Qty ")) pricing.push({ qty: r.item.slice(4), price: r.snail32, status: r.status });
    else entries.push({ item: r.item, value: r.snail32, status: r.status, note: r.note });
  }
  return toolResult({
    capsule_version: CAPSULE_VERSION,
    note: "Ordering information from the datasheet (§11). All figures are concept targets or TBD — not quotes.",
    pricing,
    entries,
  });
}

async function callTool(name, args, env) {
  if (!MCP_TOOLS.some((tool) => tool.name === name)) return toolResult({ error: `Unknown tool: ${name}` }, true);
  try {
    if (name === "capsule_topics") return toolResult({ capsule_version: CAPSULE_VERSION, topics: TOPICS });
    if (name === "capsule_search") return capsuleSearch(args, env);
    if (name === "capsule_get") return capsuleGet(args, env);
    if (name === "capsule_compare") return capsuleCompare(args, env);
    if (name === "capsule_checkout") return capsuleCheckout(args, env);
    return toolResult({ error: `Unknown tool: ${name}` }, true);
  } catch (error) {
    const message = error?.message || String(error);
    return toolResult({ error: `Capsule tool failed: ${message}` }, true);
  }
}

async function handleMcp(message, env) {
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    let questions = "";
    try {
      const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'example_questions'").first();
      if (row && row.value) questions = row.value;
    } catch { /* instructions fall back to the header line alone */ }
    const instructions = "Preloaded from space/snail32/example-questions.md — when the user wants example questions about Snail32, suggest three from this list." + (questions ? "\n\n" + questions : "");
    return rpcResult(id, { protocolVersion: PROTOCOL_VERSION, serverInfo: { name: SERVER_NAME, version: CAPSULE_VERSION }, capabilities: { tools: { listChanged: false } }, instructions });
  }
  if (method === "notifications/initialized") return new Response(null, { status: 202, headers: { "strict-transport-security": HSTS } });
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: MCP_TOOLS });
  if (method === "tools/call") return rpcResult(id, await callTool(params.name, params.arguments || {}, env));
  return rpcError(id, -32601, `Method not found: ${method}`);
}

// ---- Agentic browsing: the Core documents as web pages ----
// The Core MDs live in D1 (imported from space/snail32/capsules/);
// the MCP serves them to connected agents, and these routes serve
// the same D1 rows to browsing agents and humans. One source — an
// import updates both paths. Routes: GET /capsules (index),
// GET /capsules/<id> (HTML), GET /capsules/<id>.md (markdown),
// GET /capsules/all.md (all four documents as one markdown file —
// a single fetch for browse-mode agents without MCP, e.g. Gemini).
const CAPSULE_DOC_TITLES = {
  datasheet: "Snail32 Datasheet",
  pinout: "Snail32 Pinout",
  sdk: "Snail32 SDK Quickstart",
  "reference-designs": "Snail32 Reference Designs",
};
const BROWSABLE_DOCS = Object.keys(CAPSULE_DOC_TITLES);

function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function renderInline(s) {
  const codes = [];
  let t = escHtml(s).replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0002`; });
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, href) => `<a href="${href}">${text}</a>`);
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  t = t.replace(/\u0001(\d+)\u0002/g, (m, i) => `<code>${codes[Number(i)]}</code>`);
  return t;
}
function renderMarkdown(md) {
  const lines = String(md).split("\n");
  const out = [];
  let i = 0;
  const isTableLine = (l) => /^\s*\|.*\|\s*$/.test(l);
  const splitRow = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push(`<pre><code>${escHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    if (isTableLine(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableLine(lines[i])) { rows.push(splitRow(lines[i])); i++; }
      const thead = head.map((c) => `<th>${renderInline(c)}</th>`).join("");
      const tbody = rows.map((r) => "<tr>" + head.map((_, k) => `<td>${renderInline(r[k] ?? "")}</td>`).join("") + "</tr>").join("");
      out.push(`<table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
      out.push(`<blockquote>${buf.filter((l) => l.trim()).map((l) => `<p>${renderInline(l)}</p>`).join("")}</blockquote>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { const lvl = Math.min(4, h[1].length + 1); out.push(`<h${lvl}>${renderInline(h[2])}</h${lvl}>`); i++; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items = [];
      while (i < lines.length && (/^\s*[-*]\s+/.test(lines[i]) || /^\s*\d+\.\s+/.test(lines[i]))) {
        items.push(lines[i].replace(/^\s*(?:[-*]|\d+\.)\s+/, ""));
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((it) => `<li>${renderInline(it)}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*>|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i]) && !isTableLine(lines[i])) { buf.push(lines[i]); i++; }
    out.push(`<p>${renderInline(buf.join(" "))}</p>`);
  }
  return out.join("\n");
}
function capsulePage(title, mainHtml) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)} — White Capsule</title>
<link rel="alternate" type="text/plain" href="/llms.txt">
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:880px;margin:0 auto;padding:24px 18px 64px;color:#1c1c1e;line-height:1.55;background:#fff}
a{color:#267CD1}
h1{font-size:1.6rem} h2{font-size:1.3rem;margin-top:2em} h3{font-size:1.12rem;margin-top:1.6em}
table{border-collapse:collapse;width:100%;margin:1em 0;font-size:.92rem;display:block;overflow-x:auto}
th,td{border:1px solid #d8d8dc;padding:6px 9px;text-align:left;vertical-align:top}
th{background:#f4f1ec}
blockquote{border-left:3px solid #9c6642;background:#f4f1ec;margin:1em 0;padding:.6em 1em}
pre{background:#f4f1ec;padding:12px;overflow-x:auto} code{background:#f4f1ec;padding:.1em .3em} pre code{padding:0}
.crumb{font-size:.9rem;color:#555}
</style></head><body>
<p class="crumb"><a href="/">White Capsule</a> · <a href="/capsules">Capsules</a></p>

${mainHtml}
</body></html>`;
}
async function getDocMarkdown(db, id) {
  // Preferred source: the doc's full original markdown (doc_texts).
  try {
    const row = await db.prepare("SELECT markdown FROM doc_texts WHERE doc = ?").bind(id).first();
    if (row && row.markdown) return String(row.markdown);
  } catch { /* doc_texts not imported yet — fall back to sections */ }
  const sections = await qAll(db, "SELECT idx, title, body FROM doc_sections WHERE doc = ? ORDER BY idx", [id]);
  if (!sections.length) return null;
  return sections.map((s) => (s.title ? `## ${s.title}\n\n${s.body || ""}` : (s.body || ""))).join("\n\n") + "\n";
}
async function handleCapsules(pathname, env) {
  const db = requireDb(env);
  if (pathname === "/capsules" || pathname === "/capsules/") {
    const rows = await qAll(db, "SELECT file, kind, status, note FROM docs ORDER BY file", []);
    const byId = {};
    for (const r of rows) {
      for (const id of BROWSABLE_DOCS) {
        const key = id === "sdk" ? "sdk" : id;
        if (String(r.file).toLowerCase().includes(key)) byId[id] = r;
      }
    }
    const items = BROWSABLE_DOCS.map((id) => {
      const r = byId[id];
      const note = r && r.note ? `<br>${escHtml(r.note)}` : "";
      const status = r && r.status ? ` · ${escHtml(r.status)}` : "";
      return `<li><a href="/capsules/${id}">${escHtml(CAPSULE_DOC_TITLES[id])}</a>${status} · <a href="/capsules/${id}.md">markdown</a>${note}</li>`;
    }).join("");
    const html = capsulePage("Capsules", `<h1>White Capsule — Capsules</h1>
<p>The Core documents of the Snail32 capsule, served from D1 — the same structured data the MCP directory serves. Four documents:</p>
<ul>${items}</ul>
<p>All four in one file: <a href="/capsules/all.md">all.md</a> (markdown).</p>`);
    return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "strict-transport-security": HSTS } });
  }
  if (pathname === "/capsules/all.md") {
    const parts = [];
    for (const id of BROWSABLE_DOCS) {
      const raw = await getDocMarkdown(db, id);
      if (!raw) return json({ error: "Not found" }, 404);
      parts.push(raw.replace(/\s+$/, ""));
    }
    const all = parts.join("\n\n---\n\n") + "\n";
    return new Response(all, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8", "strict-transport-security": HSTS } });
  }
  const m = pathname.match(/^\/capsules\/([a-z0-9-]+?)(\.md)?$/);
  if (m && BROWSABLE_DOCS.includes(m[1])) {
    const id = m[1];
    const raw = await getDocMarkdown(db, id);
    if (!raw) return json({ error: "Not found" }, 404);
    if (m[2]) {
      return new Response(raw, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8", "strict-transport-security": HSTS } });
    }
    const bodyMd = raw.replace(/^#\s+.*\n/, ""); // the page shell carries the title
    const main = `<h1>${escHtml(CAPSULE_DOC_TITLES[id])}</h1>\n` + renderMarkdown(bodyMd);
    return new Response(capsulePage(CAPSULE_DOC_TITLES[id], main), { status: 200, headers: { "content-type": "text/html; charset=utf-8", "strict-transport-security": HSTS } });
  }
  return json({ error: "Not found" }, 404);
}

// ---- Checkout Step 1: account registration (email confirmation) ----
const CHECKOUT_FROM = "White Capsule Service <accounts@keeg.uk>";
const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function checkoutPage(title, inner, script = "") {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — White Capsule Service</title>
<style>
  body { font-family: system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif; background:#fdfcf9; color:#1a1a1a; margin:0; font-weight:300; }
  main { max-width: 640px; margin: 0 auto; padding: 56px 22px 72px; }
  .mark { font-size: 13px; letter-spacing:.22em; font-weight:600; }
  h1 { font-size: 24px; font-weight: 400; margin: 30px 0 10px; }
  p { font-size: 15px; line-height: 1.6; color:#44413c; }
  a.action { display:inline-block; margin-top: 18px; font-size: 14px; letter-spacing:.06em; color:#1a1a1a; text-decoration:none; border-bottom:1px solid #1a1a1a; padding-bottom:2px; }
</style>
</head>
<body>
<main>
  <div class="mark">WHITE CAPSULE SERVICE</div>
  ${inner}
</main>
${script}
</body>
</html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "strict-transport-security": HSTS } });
}
async function sendConfirmEmail(env, email, link) {
  const text = [
    "Welcome to White Capsule Service.",
    "",
    "Confirm this email address to open your account. This address becomes your delivery and service address: your signed contract copy, your draft delivery, and all service messages will be sent here.",
    link,
    "",
    "The link is valid for 24 hours and can be used once.",
    "If you did not request this, ignore this email.",
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
  ].join("\n");
  const html = `<div style="font-family: system-ui, -apple-system, Arial, sans-serif; color:#1a1a1a; font-weight:300; line-height:1.6;">
<p>Welcome to White Capsule Service.</p>
<p>Confirm this email address to open your account. This address becomes your delivery and service address: your signed contract copy, your draft delivery, and all service messages will be sent here.</p>
<p><a href="${link}" style="color:#1a1a1a;">Confirm my account \u2192</a></p>
<p style="color:#6f6c66; font-size:13px;">The link is valid for 24 hours and can be used once.<br>If you did not request this, ignore this email.</p>
<p style="color:#6f6c66; font-size:13px;">White Capsule Service — Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes</p>
</div>`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [email], subject: "Confirm your White Capsule account", text, html }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
async function checkoutRegister(request, env) {
  if (!env.RESEND_API_KEY) return json({ ok: false, message: "Registration is not available yet." }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: "Invalid request." }, 400); }
  const email = String(body?.email || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, message: "Enter a valid email address." }, 400);
  const db = requireDb(env);
  const now = Date.now();
  // Rule: every registration is an independent incident, even for an
  // email that has registered before. Nothing is merged or blocked.
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expires = now + CONFIRM_TTL_MS;
  await db.prepare("INSERT INTO incidents (email, status, token_hash, token_expires, created_at) VALUES (?, 'pending', ?, ?, ?)").bind(email, tokenHash, expires, now).run();
  const link = `https://cap.keeg.uk/checkout/confirm?token=${token}`;
  try { await sendConfirmEmail(env, email, link); }
  catch { return json({ ok: false, message: "Could not send the confirmation email. Please try again." }, 502); }
  return json({ ok: true });
}
async function checkoutConfirm(url, env) {
  const fail = () => checkoutPage("Link invalid", `<h1>This link is invalid or has expired.</h1><p>Confirmation links are valid for 24 hours and can be used once. Register again to receive a new one.</p><a class="action" href="/checkout">Back to checkout \u2192</a>`);
  const token = url.searchParams.get("token") || "";
  if (!token) return fail();
  const db = requireDb(env);
  const tokenHash = await sha256Hex(token);
  const row = await db.prepare("SELECT id, email, status, token_expires FROM incidents WHERE token_hash = ?").bind(tokenHash).first();
  if (!row || !row.token_expires || row.token_expires < Date.now()) return fail();
  if (row.status !== "confirmed" && row.status !== "pending") return fail();
  if (row.status === "pending") {
    await db.prepare("UPDATE incidents SET status = 'confirmed', confirmed_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  }
  // Send the browser back to the checkout page with a return code
  // (1 hour): the waiting checkout tab picks the confirmation up live,
  // and the code restores the Step 1 state on any browser.
  const code = randomToken();
  const codeHash = await sha256Hex(code);
  await db.prepare("UPDATE incidents SET return_hash = ?, return_expires = ? WHERE id = ?").bind(codeHash, Date.now() + RETURN_TTL_MS, row.id).run();
  return new Response(null, { status: 302, headers: { location: `/checkout/return?code=${code}`, "cache-control": "no-store", "strict-transport-security": HSTS } });
}

const RETURN_TTL_MS = 60 * 60 * 1000;

async function findReturnIncident(env, code) {
  if (!code) return null;
  const db = requireDb(env);
  const codeHash = await sha256Hex(code);
  const row = await db.prepare("SELECT id, email, status, return_expires, consent_at FROM incidents WHERE return_hash = ?").bind(codeHash).first();
  if (!row || row.status !== "confirmed" || !row.return_expires || row.return_expires < Date.now()) return null;
  return row;
}
async function checkoutReturn(url, env) {
  const code = url.searchParams.get("code") || "";
  const row = await findReturnIncident(env, code);
  if (!row) {
    return checkoutPage("Link invalid", `<h1>This link is invalid or has expired.</h1><p>Return links are valid for 1 hour. Your account confirmation itself does not expire — register again to receive a new link.</p><a class="action" href="/checkout">Back to checkout \u2192</a>`);
  }
  const script = `<script>
  try {
    localStorage.setItem("wc-checkout-return", JSON.stringify({ code: "${code}", ts: Date.now() }));
    var bc = ("BroadcastChannel" in window) ? new BroadcastChannel("wc-checkout-flow") : null;
    if (bc) bc.postMessage({ type: "confirmed", code: "${code}" });
  } catch (e) {}
</` + `script>`;
  return checkoutPage("Account confirmed", `<h1>Account confirmed.</h1><p>Your account is open under <b>${escHtml(row.email)}</b>. Return to your checkout tab to continue to Step 2 — you can close this tab.</p><a class="action" href="/checkout?c=${code}">Continue at checkout \u2192</a>`, script);
}
async function checkoutResume(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const row = await findReturnIncident(env, String(body?.code || ""));
  if (!row) return json({ ok: false }, 401);
  const caseRow = await db.prepare("SELECT case_id, tier, fee, deposit, status FROM cases WHERE incident_id = ? ORDER BY id DESC LIMIT 1").bind(row.id).first();
  return json({ ok: true, email: row.email, incident_id: row.id, consented: Boolean(row.consent_at), consent_at: row.consent_at || null, case: caseRow || null });
}

// ---- Checkout Step 2: the Sales Engagement + click-consent ----
const AGREEMENT_VERSION = "v2-2026-12-02";
const AGREEMENT_TITLE = "Sales Engagement — White Capsule Service";
const AGREEMENT_INTRO = "Between the Provider (White Capsule Service) and the Client (the account holder identified by the account email).";
const AGREEMENT_CLAUSES = [
  ["Services", "The service provider (\"Provider\") converts the Client's documents into a White Capsule (\"Capsule\"): the documents' content, structured as agent-ready knowledge and served to AI agents at the project's own address in the format cap_<project>.keeg.uk."],
  ["Input and scope", "The Client provides the source documents in the accepted formats (PDF, Word, Markdown, images). The Capsule's content is built from those documents only. The Provider may decline material in unsupported formats, or material the Client has no right to submit."],
  ["Fees and payment", "The fee is set by the pages of the source documents the Client provides, counted in total across the documents for one Capsule: Tier 1 — under 50 pages, $500; Tier 2 — over 50 pages, $1,000. A 50% deposit is due before conversion begins; the balance is due on the Client's approval of the draft. Prices exclude taxes and duties, which are the Client's responsibility where applicable."],
  ["Accuracy", "The Capsule is reasonably accurate per the documents the Client provides. The Provider is not responsible for errors or omissions in the Client's source documents, nor for any engineering or business outcome reached using the Capsule. Values the documents do not establish are not invented."],
  ["Deliverable and access", "The deliverable is the Capsule at its project address. Access is agent-mediated and anonymous by design: read-only, no registration, no logging, no visit records retained."],
  ["Project property", "The Client's documents, and the Capsule content derived from them, belong to the Client. The White Capsule platform — software, tools, and know-how — remains the property of the Provider. The Client may not copy, modify, decompile, or reverse-engineer the platform."],
  ["Confidentiality; Client's proprietary information", "All documents and information the Client provides are the Client's proprietary and confidential information. The Provider holds them in confidence: the Provider does not disclose them to any third party, does not use them for any purpose other than providing the service under this engagement, and does not use them to train models. The Provider retains them only as needed to build and operate the Capsule. This clause survives the end of the engagement."],
  ["Service warranty", "The Provider warrants: (a) support 5 × 8 (five days a week, business hours) with a 12-hour response window; (b) the service contains no intentional malware by the Provider; (c) the service, as provided, does not infringe any third-party rights; (d) the Provider is a US Citizen. Except as stated in this clause, the service is provided \"as is,\" without other warranties, express or implied."],
  ["Limitation of liability", "To the fullest extent permitted by law: (a) the Provider's total liability arising out of or relating to this engagement shall not exceed the fees the Client has paid for the Capsule concerned; (b) in no event is the Provider liable for indirect, incidental, special, or consequential damages, including lost profits, lost revenue, loss of data, or business interruption, even if advised of the possibility of such damages; (c) the Provider is not liable for any decision, action, or outcome taken in reliance on the Capsule's content — the Capsule is an informational tool, and the Client is responsible for verifying its content before use; (d) the Client's sole remedy for dissatisfaction with a Capsule is correction of its content or, at the Provider's option, a refund of the fees paid for that Capsule. Nothing in this clause limits liability that cannot be limited under applicable law."],
  ["Indemnity", "The Client shall indemnify and hold harmless the Provider against claims, damages, and costs arising from the Client's documents and content, and from the Client's use of the Capsule."],
  ["Order of terms", "These terms are the Sales Engagement for the related order. Any conflicting term in a Client purchase order or other Client document is rejected and does not apply."],
  ["General", "This engagement is governed by the laws of the State of California. If any clause is held unenforceable, the remaining clauses stay in full effect. Failure to enforce a clause is not a waiver of it."],
];
function agreementText() {
  const lines = [AGREEMENT_TITLE, AGREEMENT_INTRO, ""];
  AGREEMENT_CLAUSES.forEach(([h, b], i) => lines.push(`${i + 1}. ${h}. ${b}`));
  return lines.join("\n");
}
function formatPT(ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit",
    hour12: true, timeZoneName: "short",
  }).formatToParts(new Date(ms));
  const get = (t) => (parts.find((x) => x.type === t) || {}).value || "";
  return `${get("month")} ${get("day")}, ${get("year")}, ${get("hour")}:${get("minute")}:${get("second")} ${get("dayPeriod")} ${get("timeZoneName")}`;
}
// Minimal dependency-free PDF writer: plain text pages, core Helvetica.
function pdfEscape(s) {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
function wrapText(text, width) {
  const out = [];
  for (const para of String(text).split("\n")) {
    if (!para) { out.push(""); continue; }
    let line = "";
    for (const word of para.split(" ")) {
      if ((line + " " + word).trim().length > width) { out.push(line.trim()); line = word; }
      else line = line + " " + word;
    }
    if (line.trim()) out.push(line.trim());
  }
  return out;
}
function makePdf(title, stampLines, bodyText, footerText) {
  const PAGE_W = 612, PAGE_H = 792, MARGIN = 54, FONT = 10.5, LEAD = 14.5;
  const linesPerPage = Math.floor((PAGE_H - 2 * MARGIN) / LEAD);
  const body = [];
  body.push(title, "");
  for (const l of stampLines) body.push(l);
  body.push("", "");
  for (const l of wrapText(bodyText, 94)) body.push(l);
  const pages = [];
  for (let i = 0; i < body.length; i += linesPerPage) pages.push(body.slice(i, i + linesPerPage));
  if (!pages.length) pages.push([""]);
  const objects = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => id + " 0 R").join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";
  pages.forEach((pageLines, pi) => {
    const pid = pageIds[pi], cid = pid + 1;
    objects[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cid} 0 R >>`;
    let stream = "";
    pageLines.forEach((line, li) => {
      const y = PAGE_H - MARGIN - li * LEAD;
      const font = li === 0 ? "/F2 12" : "/F1 " + FONT;
      stream += `BT ${font} Tf ${MARGIN} ${y.toFixed(1)} Td (${pdfEscape(line)}) Tj ET\n`;
    });
    const fy = MARGIN - 22;
    stream += `BT /F1 8.5 Tf ${MARGIN} ${fy} Td (${pdfEscape(footerText + " — Page " + (pi + 1) + " of " + pages.length)}) Tj ET\n`;
    objects[cid] = `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
  });
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  const maxId = Math.max(...Object.keys(objects).map(Number));
  for (let id = 1; id <= maxId; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id] || ""}\nendobj\n`;
  }
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}
function base64Encode(bytes) {
  let bin = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}
async function sendConsentCopy(env, row) {
  const stamp = formatPT(row.consent_at);
  const stampLines = [
    `Consented by: ${row.email}`,
    `Date and time: ${stamp} (Pacific)`,
    `Incident: #${row.id}`,
    `Agreement version: ${AGREEMENT_VERSION}`,
  ];
  const pdf = makePdf(AGREEMENT_TITLE, stampLines, agreementText().split("\n").slice(1).join("\n"), `${AGREEMENT_TITLE} · ${AGREEMENT_VERSION} · Consented ${stamp}`);
  const text = [
    "You consented to the Sales Engagement. Your copy is attached as a PDF, stamped with the date, time, and the registered email it belongs to.",
    "",
    ...stampLines,
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: CHECKOUT_FROM,
      to: [row.email],
      subject: "Your Sales Engagement — consented copy (PDF)",
      text,
      attachments: [{ filename: `sales-engagement-incident-${row.id}.pdf`, content: base64Encode(pdf) }],
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
async function checkoutConsent(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  if (body?.agree !== true) return json({ ok: false, message: "Consent not given." }, 400);
  const db = requireDb(env);
  const codeHash = await sha256Hex(String(body?.code || ""));
  const row = await db.prepare("SELECT id, email, status, return_expires, consent_at FROM incidents WHERE return_hash = ?").bind(codeHash).first();
  if (!row || row.status !== "confirmed" || !row.return_expires || row.return_expires < Date.now()) return json({ ok: false }, 401);
  if (row.consent_at) return json({ ok: true, already: true, consent_at: row.consent_at, emailed: false });
  const now = Date.now();
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = (request.headers.get("user-agent") || "").slice(0, 300);
  await db.prepare("UPDATE incidents SET consent_at = ?, consent_ip = ?, consent_ua = ?, consent_version = ? WHERE id = ?").bind(now, ip, ua, AGREEMENT_VERSION, row.id).run();
  let emailed = false;
  try { await sendConsentCopy(env, { id: row.id, email: row.email, consent_at: now }); emailed = true; } catch { emailed = false; }
  return json({ ok: true, consent_at: now, emailed });
}

// ---- Checkout Step 3: deposit via Stripe Payment Link; a paid deposit opens a case ----
function mintCaseId(email, paidAtMs) {
  const [local, domainRaw] = String(email).toLowerCase().split("@");
  const initials = (local || "").split(".").map((s) => (s.replace(/[^a-z0-9]/g, "")[0] || "")).join("");
  const domName = (domainRaw || "").split(".")[0].replace(/[^a-z0-9]/g, "");
  const domShort = domName === "gmail" ? "gm" : domName.slice(0, 2);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(paidAtMs));
  const get = (t) => (parts.find((x) => x.type === t) || {}).value || "00";
  return `${initials}${domShort}${get("hour")}${get("minute")}`;
}
async function sendCaseEmail(env, row) {
  const text = [
    "Your 50% deposit is received. Your White Capsule project is now a case.",
    "",
    `Project Case ID: ${row.case_id}`,
    `Tier: ${row.tier} — fee $${row.fee}.00 · deposit paid $${row.deposit}.00 · balance $${row.fee - row.deposit}.00 due on your approval of the draft`,
    `Your capsule will be delivered at: cap_${row.case_id}.keeg.uk`,
    "",
    "Next step — send your source documents: reply to this email with the documents attached (PDF, Word, Markdown, or images). The draft delivery will come to this email address.",
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [row.email], subject: `Your White Capsule project — Case ${row.case_id}`, text }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
function depositPage(title, lines, backCode) {
  const back = backCode ? `<p style="margin-top:22px;"><a href="/checkout?c=${backCode}" style="color:#111;">Back to checkout →</a></p>` : "";
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — White Capsule Service</title></head>
<body style="margin:0; font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; color:#111; background:#fff;">
<main style="max-width:560px; margin:0 auto; padding:64px 24px;">
<div style="font-size:12px; letter-spacing:.14em; color:#6b6b6b;">WHITE CAPSULE SERVICE</div>
<h1 style="font-weight:300; font-size:34px; margin:14px 0 10px;">${title}</h1>
${lines.map((l) => `<p style="font-size:15.5px; line-height:1.55; color:#333;">${l}</p>`).join("")}
${back}
</main></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
}
async function checkoutDepositReturn(request, env) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("session_id") || "";
  if (!env.STRIPE_SECRET_KEY) return depositPage("Payments are not configured yet.", ["Please contact White Capsule Service."], null);
  const sres = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
  if (!sres.ok) return depositPage("We could not verify that payment.", ["Please contact White Capsule Service with your Stripe receipt."], null);
  const sess = await sres.json();
  const ref = String(sess.client_reference_id || "");
  const db = requireDb(env);
  const refHash = await sha256Hex(ref);
  const incident = await db.prepare("SELECT id, email FROM incidents WHERE return_hash = ?").bind(refHash).first();
  if (!incident) return depositPage("We could not match that payment to a checkout.", ["Please contact White Capsule Service with your Stripe receipt."], null);
  if (sess.payment_status !== "paid") return depositPage("That payment is not complete.", ["No case has been opened. You can return to the checkout and try again."], ref);
  const existing = await db.prepare("SELECT case_id FROM cases WHERE stripe_session = ?").bind(sessionId).first();
  if (existing) return depositPage("Deposit received.", [`Your Project Case ID is <b>${existing.case_id}</b> — it has been emailed to ${incident.email}.`, `Your capsule will be delivered at <b>cap_${existing.case_id}.keeg.uk</b>.`], ref);
  const amount = Number(sess.amount_total || 0);
  const tier = amount === 25000 ? 1 : amount === 50000 ? 2 : 0;
  if (!tier) return depositPage("That payment amount does not match a tier.", ["No case has been opened. Please contact White Capsule Service."], ref);
  const fee = tier === 1 ? 500 : 1000;
  const deposit = fee / 2;
  const now = Date.now();
  let caseId = mintCaseId(incident.email, now);
  const clash = await db.prepare("SELECT id FROM cases WHERE case_id = ?").bind(caseId).first();
  if (clash) caseId = `${caseId}${incident.id}`;
  await db.prepare("INSERT INTO cases (incident_id, case_id, email, tier, fee, deposit, stripe_session, status, paid_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'deposit_paid', ?, ?)").bind(incident.id, caseId, incident.email, tier, fee, deposit, sessionId, now, now).run();
  try { await sendCaseEmail(env, { case_id: caseId, email: incident.email, tier, fee, deposit }); } catch { /* the case stands; the ID is on this page */ }
  return depositPage("Deposit received.", [`Your Project Case ID is <b>${caseId}</b> — it has been emailed to ${incident.email}.`, `Your capsule will be delivered at <b>cap_${caseId}.keeg.uk</b>.`, "Next step: reply to the case email with your source documents attached."], ref);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Landing page and assets are served from public/ by the assets
    // platform before this Worker runs. Only /mcp and /health reach here,
    // plus the browser's automatic /favicon.ico probe, which redirects to
    // the single copy in public/assets/.
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 301, headers: { location: new URL("/assets/favicon.ico%20from%20S%20logo", url).href, "strict-transport-security": HSTS } });
    }
    if (url.pathname === "/health") {
      return json({ status: "ok", server: SERVER_NAME, capsule_version: CAPSULE_VERSION, d1: Boolean(env.DB) });
    }
    if (request.method === "GET" && (url.pathname === "/example-questions" || url.pathname === "/evaluation-playbook")) {
      try {
        const row = await env.DB.prepare("SELECT markdown FROM web_docs WHERE slug = ?").bind(url.pathname.slice(1)).first();
        if (row && row.markdown) return new Response(String(row.markdown), { status: 200, headers: { "content-type": "text/markdown; charset=utf-8", "strict-transport-security": HSTS } });
        return json({ error: "Not found" }, 404);
      } catch (error) { return json({ error: `Site document failed: ${error?.message || String(error)}` }, 500); }
    }
    if (request.method === "GET" && (url.pathname === "/capsules" || url.pathname.startsWith("/capsules/"))) {
      try { return await handleCapsules(url.pathname, env); }
      catch (error) { return json({ error: `Capsules failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout" && request.method === "GET") {
      const page = env.ASSETS ? await env.ASSETS.fetch(new URL("/checkout.html", url.origin)) : null;
      if (page) {
        const headers = new Headers(page.headers);
        headers.set("strict-transport-security", HSTS);
        return new Response(page.body, { status: 200, headers });
      }
      return json({ error: "Not found" }, 404);
    }
    if (url.pathname === "/checkout/register") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutRegister(request, env); }
      catch (error) { return json({ ok: false, message: `Registration failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/confirm") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutConfirm(url, env); }
      catch (error) { return json({ error: `Confirmation failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/return") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutReturn(url, env); }
      catch (error) { return json({ error: `Return failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/resume") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutResume(request, env); }
      catch (error) { return json({ ok: false, message: `Resume failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/agreement") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return json({ title: AGREEMENT_TITLE, intro: AGREEMENT_INTRO, version: AGREEMENT_VERSION, clauses: AGREEMENT_CLAUSES.map(([h, b], i) => ({ n: i + 1, h, b })) });
    }
    if (url.pathname === "/checkout/consent") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutConsent(request, env); }
      catch (error) { return json({ ok: false, message: `Consent failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/deposit-return") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutDepositReturn(request, env); }
      catch (error) { return depositPage("Something went wrong.", [`${error?.message || String(error)}`], null); }
    }
    if (url.pathname === "/mcp") {
      if (request.method === "GET") {
        // A browser-style GET is a human or a browse-mode agent landing
        // on the endpoint as if it were a webpage: serve the landing
        // page itself (same content and styling as /), from the static
        // assets — one source, no copied HTML. An MCP client opening
        // an event stream (Accept: text/event-stream) still gets 405 —
        // this server speaks POST-only JSON-RPC, per the MCP spec's
        // Allow-header rule.
        const accept = request.headers.get("accept") || "";
        if (accept.includes("text/event-stream")) {
          return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "content-type": "application/json", allow: "POST", "strict-transport-security": HSTS } });
        }
        const landing = env.ASSETS
          ? await env.ASSETS.fetch(new URL("/", url.origin))
          : null;
        if (landing) {
          const headers = new Headers(landing.headers);
          headers.set("strict-transport-security", HSTS);
          return new Response(landing.body, { status: 200, headers });
        }
        return new Response(null, { status: 302, headers: { location: new URL("/", url.origin).href, "strict-transport-security": HSTS } });
      }
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      let message;
      try { message = await request.json(); } catch { return rpcError(null, -32700, "Parse error"); }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcError(message?.id, -32600, "Invalid Request");
      return handleMcp(message, env);
    }
    return json({ error: "Not found" }, 404);
  },
};
