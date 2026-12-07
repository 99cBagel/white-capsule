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
const CHECKOUT_FROM = "White Capsule Service <simon@keeg.uk>";
const CODE_TTL_MS = 15 * 60 * 1000;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// 128-bit key, base64url (22 chars) — the sticker / case-key strength
// settled with the operator (Private Capsule pattern): all security in
// the key, the id in front of it is only a handle. Only the SHA-256
// hash is ever stored.
function key128() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sendCodeEmail(env, email, code, cardUrl) {
  const text = [
    "Welcome to White Capsule Service.",
    "",
    "Your 3-digit confirmation code is:",
    "",
    code,
    "",
    "Enter it on the Order Now page to open your account. The code expires in 15 minutes.",
    "",
    `Your checkout card — check the status of your order at any time: ${cardUrl}`,
    "",
    "This address becomes your delivery and service address: your contract copy, your draft delivery, and all service messages will be sent here.",
    "If you did not request this, ignore this email.",
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
    "Simon - 619-837-5544",
  ].join("\n");
  const html = `<div style="font-family: system-ui, -apple-system, Arial, sans-serif; color:#1a1a1a; font-weight:300; line-height:1.6;">
<p>Welcome to White Capsule Service.</p>
<p>Your 3-digit confirmation code is:</p>
<p style="font-size:32px; font-weight:600; letter-spacing:.35em; margin:10px 0;">${code}</p>
<p>Enter it on the Order Now page to open your account. The code expires in 15 minutes.</p>
<p>Your checkout card — check the status of your order at any time: <a href="${cardUrl}">${cardUrl}</a></p>
<p style="color:#6f6c66; font-size:13px;">This address becomes your delivery and service address: your contract copy, your draft delivery, and all service messages will be sent here.<br>If you did not request this, ignore this email.</p>
<p style="color:#6f6c66; font-size:13px;">White Capsule Service — Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes<br />Simon - 619-837-5544</p>
</div>`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [email], subject: `Your White Capsule code: ${code}`, text, html }),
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
  // Confirmation is a 3-digit code typed on the checkout page — no link.
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000).padStart(3, "0");
  const codeHash = await sha256Hex(code);
  const expires = now + CODE_TTL_MS;
  const info = await db.prepare("INSERT INTO incidents (email, status, token_hash, token_expires, created_at) VALUES (?, 'pending', ?, ?, ?)").bind(email, codeHash, expires, now).run();
  const incidentId = info.meta.last_row_id;
  // The checkout card is born with the incident: store only the hash
  // of the derived card code; the URL goes into the code email.
  const cardUrl = await cardUrlFor(env, incidentId);
  const cardCode = cardUrl.split("?c=")[1];
  await db.prepare("UPDATE incidents SET card_hash = ? WHERE id = ?").bind(await sha256Hex(cardCode), incidentId).run();
  try { await sendCodeEmail(env, email, code, cardUrl); }
  catch { return json({ ok: false, message: "Could not send the code email. Please try again." }, 502); }
  return json({ ok: true, incident_id: incidentId });
}
async function checkoutVerify(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: "Invalid request." }, 400); }
  const incidentId = Number(body?.incident_id || 0);
  const code = String(body?.code || "").trim();
  if (!incidentId || !/^\d{3}$/.test(code)) return json({ ok: false, message: "Enter the 3-digit code from the email." }, 400);
  const db = requireDb(env);
  const row = await db.prepare("SELECT id, email, status, token_hash, token_expires, attempts FROM incidents WHERE id = ?").bind(incidentId).first();
  if (!row || row.status !== "pending") return json({ ok: false, message: "That registration is no longer open. Please register again." }, 400);
  if ((row.attempts || 0) >= 5) return json({ ok: false, message: "Too many tries. Please register again to get a new code." }, 400);
  if (!row.token_expires || row.token_expires < Date.now()) return json({ ok: false, message: "That code has expired. Please register again to get a new code." }, 400);
  const hash = await sha256Hex(code);
  if (hash !== row.token_hash) {
    await db.prepare("UPDATE incidents SET attempts = COALESCE(attempts, 0) + 1 WHERE id = ?").bind(incidentId).run();
    return json({ ok: false, message: "That code doesn't match. Check the email and try again." }, 400);
  }
  const now = Date.now();
  const sessionCode = randomToken();
  const sessionHash = await sha256Hex(sessionCode);
  // The typed code is kept as the incident's project code: it becomes
  // the digit part of the Project Case ID when the deposit is paid.
  await db.prepare("UPDATE incidents SET status = 'confirmed', confirmed_at = ?, token_hash = NULL, project_code = ?, return_hash = ?, return_expires = ? WHERE id = ?").bind(now, code, sessionHash, now + RETURN_TTL_MS, incidentId).run();
  // The universal record is born at the confirm (meta + step 1).
  try { await recordCreate(env, { id: incidentId, email: row.email }, request, code); } catch { /* the incident stands */ }
  return json({ ok: true, email: row.email, incident_id: incidentId, code: sessionCode, consented: false, consent_at: null, case: null });
}
const RETURN_TTL_MS = 60 * 60 * 1000;

async function findReturnIncident(env, code) {
  if (!code) return null;
  const db = requireDb(env);
  const codeHash = await sha256Hex(code);
  const row = await db.prepare("SELECT id, email, status, return_expires, consent_at, consent_tier, path, nda_status, fork_tier, sticker_used_at FROM incidents WHERE return_hash = ?").bind(codeHash).first();
  if (!row || row.status !== "confirmed" || !row.return_expires || row.return_expires < Date.now()) return null;
  return row;
}
async function checkoutResume(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const row = await findReturnIncident(env, String(body?.code || ""));
  if (!row) return json({ ok: false }, 401);
  const db = requireDb(env);
  const caseRow = await db.prepare("SELECT case_id, tier, fee, deposit, status FROM cases WHERE incident_id = ? ORDER BY id DESC LIMIT 1").bind(row.id).first();
  return json({ ok: true, email: row.email, incident_id: row.id, consented: Boolean(row.consent_at), consent_at: row.consent_at || null, consent_tier: row.consent_tier || null, path: row.path || null, nda_status: row.nda_status || null, fork_tier: row.fork_tier || null, sticker_used: Boolean(row.sticker_used_at), case: caseRow || null });
}

// ---- Checkout Step 2: the Sales Engagement + click-consent ----
const AGREEMENT_VERSION = "v10-2026-12-03";
const AGREEMENT_TITLE = "Short-Form Service Agreement";
const AGREEMENT_INTRO = "Between White Capsule Service (the Provider) and the account holder (the Client). This is a short-form agreement for a single project — one Capsule service, as described below.";
const AGREEMENT_CLAUSES = [
  ["Service", "The Provider builds an MCP-compliant knowledge service from the Client's documents and hosts it (the \"Capsule\"). The Client engages the Provider for this one project."],
  ["Pricing", "The fee follows the total pages of the source documents: Tier 1 — under 50 pages, $500; Tier 2 — over 50 pages, $1,000. A 50% deposit is due before work begins; the balance on the Client's approval of the draft."],
  ["Delivery", "Delivery is the URL endpoint of the Capsule, in the format https://<project>.keeg.uk. The Provider hosts the Capsule at that endpoint for 2 years from delivery."],
  ["Limited liability", "Any claim or damage arising from this engagement is limited to the service fees received for the Capsule concerned — the Provider's total liability shall not exceed that amount. The Provider is not liable for indirect or consequential damages, or for decisions or outcomes taken in reliance on the Capsule's content; the Client's only remedy is correction of the content or a refund of that Capsule's fees."],
  ["Client confidentiality", "The Client's documents are the Client's proprietary information, held in confidence. The Provider does not disclose them, does not use them for any other purpose, and does not use them to train models. This duty does not end when the service ends."],
  ["Property and End-of-Service Deletion", "The Provider is the sole owner of the Capsule. The Client has the right to use the Capsule during the term. At the end of the agreement, or at the Client's request, the Provider shall delete the related Capsule. When the service ends, the Provider disposes of everything Capsule-related: the hosting endpoint is taken down, the Capsule is no longer accessible to anyone, and the Capsule data are removed."],
  ["Indemnity", "The Client indemnifies and holds harmless the Provider against claims, damages, and costs arising from the Client's documents and content, and from the Client's use of the capsule."],
  ["Governing law", "This engagement is governed by the laws of the State of California. If any section is held unenforceable, the remaining sections stay in full effect."],
];
function pricingFor(tier) {
  if (tier === 1) return "Tier 1 — source documents under 50 pages. The fee is $500: a 50% deposit ($250) is due before work begins; the balance ($250) is due on the Client's approval of the draft.";
  if (tier === 2) return "Tier 2 — source documents over 50 pages. The fee is $1,000: a 50% deposit ($500) is due before work begins; the balance ($500) is due on the Client's approval of the draft.";
  return AGREEMENT_CLAUSES[1][1];
}
function clausesFor(tier) {
  return AGREEMENT_CLAUSES.map(([h, b], i) => (i === 1 ? [h, pricingFor(tier)] : [h, b]));
}
function agreementText(tier) {
  const lines = [AGREEMENT_TITLE, AGREEMENT_INTRO, ""];
  clausesFor(tier).forEach(([h, b], i) => lines.push(`${i + 1}. ${h}. ${b}`));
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
function pdfSafe(s) {
  return String(s)
    .replace(/\u2014/g, "--").replace(/\u2013/g, "-")
    .replace(/\u201C|\u201D/g, '"').replace(/\u2018|\u2019/g, "'")
    .replace(/\u00B7/g, "|").replace(/\u2026/g, "...")
    .replace(/[^\x20-\x7E\n]/g, "");
}
function pdfEscape(s) {
  return pdfSafe(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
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
function agreementAttachment(row) {
  const stamp = formatPT(row.consent_at);
  const stampLines = [
    `Consented by: ${row.email}`,
    `Date and time: ${stamp} (Pacific)`,
    ...(row.consent_tier ? [`Tier: ${row.consent_tier}`] : []),
    ...(row.case_id ? [`Project Case ID: ${row.case_id}`] : []),
    ...(row.case_id ? [`Capsule endpoint: https://${row.case_id}.keeg.uk`] : []),
    `Agreement version: ${AGREEMENT_VERSION}`,
  ];
  const pdf = makePdf(AGREEMENT_TITLE, stampLines, agreementText(row.consent_tier).split("\n").slice(1).join("\n"), `${AGREEMENT_TITLE} · ${AGREEMENT_VERSION} · Consented ${stamp}`);
  return { filename: "Agreement.pdf", content: base64Encode(pdf) };
}
async function sendConsentCopy(env, row) {
  const stamp = formatPT(row.consent_at);
  const stampLines = [
    `Consented by: ${row.email}`,
    `Date and time: ${stamp} (Pacific)`,
    ...(row.consent_tier ? [`Tier: ${row.consent_tier}`] : []),
    ...(row.case_id ? [`Project Case ID: ${row.case_id}`] : []),
    ...(row.case_id ? [`Capsule endpoint: https://${row.case_id}.keeg.uk`] : []),
    `Agreement version: ${AGREEMENT_VERSION}`,
  ];
  const pdf = makePdf(AGREEMENT_TITLE, stampLines, agreementText(row.consent_tier).split("\n").slice(1).join("\n"), `${AGREEMENT_TITLE} · ${AGREEMENT_VERSION} · Consented ${stamp}`);
  const cardUrl = await cardUrlFor(env, row.id);
  const text = [
    "You consented to the Short-Form Service Agreement. Your copy is attached as a PDF, stamped with the date, time, and the registered email it belongs to." + (row.case_id ? " It carries your Project Case ID." : ""),
    "",
    ...stampLines,
    "",
    `Your checkout card — check the status of your order at any time: ${cardUrl}`,
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
    "Simon - 619-837-5544",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: CHECKOUT_FROM,
      to: [row.email],
      bcc: [OPERATOR_EMAIL],
      subject: "Your Short-Form Service Agreement — consented copy (PDF)",
      text,
      attachments: [{ filename: "service-agreement.pdf", content: base64Encode(pdf) }],
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
async function checkoutConsent(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  if (body?.agree !== true) return json({ ok: false, message: "Consent not given." }, 400);
  const tier = Number(body?.tier || 0);
  if (tier !== 1 && tier !== 2) return json({ ok: false, message: "Select Tier 1 or Tier 2 first." }, 400);
  const db = requireDb(env);
  const codeHash = await sha256Hex(String(body?.code || ""));
  const row = await db.prepare("SELECT id, email, status, return_expires, consent_at, consent_tier, project_code FROM incidents WHERE return_hash = ?").bind(codeHash).first();
  if (!row || row.status !== "confirmed" || !row.return_expires || row.return_expires < Date.now()) return json({ ok: false }, 401);
  if (row.consent_at) {
    // The one chance was already used — the incident's consent is the
    // truth. If the record still shows Step 3 [yet-to] (the operator
    // reset it in /admin, or the ledger missed the write), complete
    // the step from the stored consent and send the backup copy, so
    // Step 3 is always completable and never loops.
    let emailed = false;
    const rec = await recordGet(env, row.id);
    if (rec && rec.step3 === "yet-to" && (row.consent_tier === 1 || row.consent_tier === 2)) {
      await recordPatch(env, row.id, { step3: `agreement-tier${row.consent_tier}` });
      try {
        await sendConsentCopy(env, { id: row.id, email: row.email, consent_at: row.consent_at, consent_tier: row.consent_tier, case_id: mintCaseId(row.email, row.project_code) });
        emailed = true;
      } catch { /* the step stands */ }
    }
    return json({ ok: true, already: true, consent_at: row.consent_at, emailed });
  }
  const now = Date.now();
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = (request.headers.get("user-agent") || "").slice(0, 300);
  await db.prepare("UPDATE incidents SET consent_at = ?, consent_ip = ?, consent_ua = ?, consent_version = ?, consent_tier = ? WHERE id = ?").bind(now, ip, ua, AGREEMENT_VERSION, tier, row.id).run();
  await recordPatch(env, row.id, { step3: `agreement-tier${tier}` });
  // The workflow (Simon's word, 2026-12-06): on signing, email the
  // client their Agreement PDF for backup. The case name is already
  // determined — pc<3-digit code> — so the stamp carries it now; the
  // post-deposit Mail 3a attaches the same PDF again with the case.
  let emailed = false;
  try {
    await sendConsentCopy(env, { id: row.id, email: row.email, consent_at: now, consent_tier: tier, case_id: mintCaseId(row.email, row.project_code) });
    emailed = true;
  } catch { /* consent stands; the copy can be re-sent by hand */ }
  return json({ ok: true, consent_at: now, emailed, tier });
}

// ---- The universal checkout_session_record (plan v3) ----
// One record per session, created at the 3-digit confirm. Every event
// writes to it; the checkout recall page paints from it alone.
const RECORD_COLUMNS = ["email", "code", "step2", "step3", "case_id", "case_key", "step4", "access_endpoint", "stripe_session", "stripe_payment_intent", "stripe_amount", "stripe_currency", "stripe_link"];
async function recordCreate(env, incident, request, code) {
  // Best-effort: the ledger never blocks the client flow it records.
  try {
    const db = requireDb(env);
    await db.prepare(
      "INSERT OR IGNORE INTO checkout_records (incident_id, created_at, ip, user_agent, email, code, step2, step3, step4, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'yet-to', 'yet-to', 'yet-to', ?)"
    ).bind(incident.id, Date.now(), request.headers.get("cf-connecting-ip") || "", request.headers.get("user-agent") || "", incident.email, code, Date.now()).run();
  } catch { /* the incident stands */ }
}
async function recordPatch(env, incidentId, patch) {
  try {
    const db = requireDb(env);
    const cols = Object.keys(patch).filter((c) => RECORD_COLUMNS.includes(c));
    if (!cols.length) return;
    const sql = `UPDATE checkout_records SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE incident_id = ?`;
    await db.prepare(sql).bind(...cols.map((c) => patch[c]), Date.now(), incidentId).run();
  } catch { /* the flow that called this stands */ }
}
async function recordGet(env, incidentId) {
  try {
    const db = requireDb(env);
    return await db.prepare("SELECT * FROM checkout_records WHERE incident_id = ?").bind(incidentId).first();
  } catch { return null; }
}
async function cardUrlFor(env, incidentId) {
  // The checkout card URL (Simon's rule, 2026-12-06): every client
  // email carries it, so the client can check the status of their
  // interest or order at any time. The card code is DERIVED, never
  // stored: HMAC(RESEND_API_KEY, 'card.<incident_id>'); D1 holds only
  // its SHA-256 (incidents.card_hash). A card arrival in the recall is
  // read-only — the session code keeps the live steps.
  const cardCode = await hmacHex(env.RESEND_API_KEY || "", `card.${incidentId}`);
  return `https://cap.keeg.uk/checkout?c=${cardCode}`;
}
async function recordEnsure(env, incident) {
  // Self-heal: if a confirmed incident has no record (its confirm ran
  // while the ledger was unavailable), derive one from the incident
  // and its case, in the backfill's shape. Note: nda_status 'requested'
  // derives step2 NDA-neutral on purpose — whether the A1 email went
  // out is exactly what cannot be proven from that flag.
  try {
    const db = requireDb(env);
    const existing = await recordGet(env, incident.id);
    if (existing) return existing;
    const caseRow = await db.prepare("SELECT * FROM cases WHERE incident_id = ?").bind(incident.id).first();
    const step2 = incident.nda_status === "returned" ? "NDA-completed" : incident.nda_status === "received" ? "NDA-in-Process" : incident.path ? "NDA-neutral" : "yet-to";
    const step3 = incident.consent_tier === 1 ? "agreement-tier1" : incident.consent_tier === 2 ? "agreement-tier2" : "yet-to";
    await db.prepare(
      "INSERT OR IGNORE INTO checkout_records (incident_id, created_at, ip, user_agent, email, code, step2, step3, case_id, case_key, step4, access_endpoint, updated_at) VALUES (?, ?, '', '', ?, ?, ?, ?, ?, NULL, ?, ?, ?)"
    ).bind(incident.id, incident.confirmed_at || Date.now(), incident.email, incident.project_code || null, step2, step3,
      caseRow ? caseRow.case_id : null, caseRow ? "deposit-succeeded" : "yet-to",
      caseRow ? `https://${caseRow.case_id}.keeg.uk/` : null, Date.now()).run();
    return recordGet(env, incident.id);
  } catch { return null; }
}

// ---- Checkout Step 2 fork: Path A (NDA first, by email) / Path B (sign now) ----
// Path A is disruptive by design: the client sends their NDA and waits
// 1–2 days for a signature, so the web flow ENDS at the fork and email
// carries the rest. The client returns through the sticker — a
// long-lived, incident-bound link (128-bit key, hash only in D1) that
// the operator pastes into the signed-NDA return email (step A4).
const OPERATOR_EMAIL = "99.cent.bagel@gmail.com";
const STICKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function stickerUrl(incidentId, key) {
  return `https://cap.keeg.uk/checkout?s=${incidentId}.${key}`;
}
async function sendPathAClientEmail(env, row) {
  // Mail A1 (Simon's streamlined text, 2026-12-06): reply with your
  // NDA. No skip/switch option is mentioned — there is none. From is
  // simon@keeg.uk, which routes replies to the operator's Gmail.
  const cardUrl = await cardUrlFor(env, row.id);
  const text = [
    "You have asked us to sign your NDA. Please reply to this email with the NDA — printable, or an e-sign link. We will sign and reply with the executed copy.",
    "",
    `Your checkout card — check the status of your order at any time: ${cardUrl}`,
    "",
    "Simon C.",
    "619-837-5544",
    "LinkedIn: https://www.linkedin.com/in/hsienchen/",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [row.email], subject: `Your White Capsule order #${row.project_code || ""} — NDA process`, text }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
async function checkoutPath(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const path = body?.path === "A" ? "A" : body?.path === "B" ? "B" : null;
  const tier = Number(body?.tier || 0);
  // Tier is optional at the fork (Step 2 is now the choice alone; the
  // tier is picked inside Fork 1 and recorded at consent).
  if (!path || (tier !== 0 && tier !== 1 && tier !== 2)) return json({ ok: false, message: "Something went wrong. Please try again." }, 400);
  const db = requireDb(env);
  const codeHash = await sha256Hex(String(body?.code || ""));
  const row = await db.prepare("SELECT id, email, status, return_expires, consent_at, path, sticker_hash, project_code FROM incidents WHERE return_hash = ?").bind(codeHash).first();
  if (!row || row.status !== "confirmed" || !row.return_expires || row.return_expires < Date.now()) return json({ ok: false }, 401);
  if (row.consent_at) return json({ ok: false, message: "The Engagement is already signed for this account." }, 400);
  // One chance, non-revertible (Simon's rule, 2026-12-06): the Step 2
  // choice, once made, stands. A DIFFERENT choice is refused; the
  // same choice again is the idempotent/recovery path below.
  if (row.path && row.path !== path) return json({ ok: false, message: "Step 2 is already done — the choice cannot be changed." }, 400);
  const now = Date.now();
  if (path === "B") {
    await db.prepare("UPDATE incidents SET path = 'B', fork_tier = ? WHERE id = ?").bind(tier || null, row.id).run();
    await recordPatch(env, row.id, { step2: "NDA-neutral" });
    return json({ ok: true, path: "B" });
  }
  // Path A: mint the sticker once; re-picking A keeps the same sticker
  // so the operator's paste-line never changes under him.
  let sticker = null;
  if (!row.sticker_hash) {
    const key = key128();
    sticker = stickerUrl(row.id, key);
    await db.prepare("UPDATE incidents SET path = 'A', nda_status = 'requested', fork_tier = ?, sticker_hash = ?, sticker_issued_at = ? WHERE id = ?")
      .bind(tier || null, await sha256Hex(key), now, row.id).run();
    // The operator notice email is out of the loop (Simon's word,
    // 2026-12-06): the sticker lives on the master record instead,
    // where /admin shows it for the A4 paste-in.
    await recordEnsure(env, row);
    try { await db.prepare("UPDATE checkout_records SET sticker = ? WHERE incident_id = ?").bind(sticker, row.id).run(); } catch { /* the fork stands */ }
  } else {
    await db.prepare("UPDATE incidents SET path = 'A', fork_tier = ? WHERE id = ?").bind(tier || null, row.id).run();
    await recordEnsure(env, row);
    const rec0 = await recordGet(env, row.id);
    if (rec0 && rec0.step2 === "NDA-in-Process") {
      return json({ ok: true, path: "A", already: true });
    }
    // The record does not show the NDA mail as sent: the first attempt
    // died between minting the sticker and sending (or the ledger was
    // down). Rotate the sticker — the old one only ever existed inside
    // the unsent operator notice — and fall through to the sends.
    const key = key128();
    sticker = stickerUrl(row.id, key);
    await db.prepare("UPDATE incidents SET nda_status = 'requested', sticker_hash = ?, sticker_issued_at = ? WHERE id = ?")
      .bind(await sha256Hex(key), now, row.id).run();
    try { await db.prepare("UPDATE checkout_records SET sticker = ? WHERE incident_id = ?").bind(sticker, row.id).run(); } catch { /* the fork stands */ }
  }
  await recordPatch(env, row.id, { step2: "NDA-in-Process" });
  const full = { id: row.id, email: row.email, fork_tier: tier || null, project_code: row.project_code };
  try { await sendPathAClientEmail(env, full); } catch { /* the fork stands; A1 can be re-sent by hand */ }
  return json({ ok: true, path: "A" });
}
function deadEndPage(line) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>White Capsule Service</title></head>
<body style="margin:0; font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; color:#111; background:#fff;">
<main style="max-width:560px; margin:0 auto; padding:64px 24px;">
<div style="font-size:12px; letter-spacing:.14em; color:#6b6b6b;">WHITE CAPSULE SERVICE</div>
<p style="font-size:15.5px; line-height:1.55; color:#333; margin-top:18px;">${line}</p>
</main></body></html>`, { status: 404, headers: { "content-type": "text/html; charset=utf-8", "strict-transport-security": HSTS } });
}
async function checkoutSticker(request, env) {
  // GET /checkout?s=<incidentId>.<key> — the sticker landing. Valid:
  // Path A incident, key hash matches, within 30 days. The click is
  // logged (time/IP/UA, consent-style evidence), then the sticker
  // wakes the normal 1-hour session and hands the browser to the
  // order page with the fresh session code. The sticker is the
  // client's lifelong key (Simon's sync rule, 2026-12-06): after the
  // case opens it stays the door — to the case page now, and to the
  // Private Capsule later; it no longer dies at case opening.
  const url = new URL(request.url);
  const s = url.searchParams.get("s") || "";
  const dot = s.indexOf(".");
  const id = dot > 0 ? Number(s.slice(0, dot)) : 0;
  const key = dot > 0 ? s.slice(dot + 1) : "";
  if (!id || !key) return deadEndPage("This link is not valid.");
  const db = requireDb(env);
  const row = await db.prepare("SELECT id, path, sticker_hash, sticker_issued_at FROM incidents WHERE id = ?").bind(id).first();
  if (!row || row.path !== "A" || !row.sticker_hash) return deadEndPage("This link is not valid.");
  if ((await sha256Hex(key)) !== row.sticker_hash) return deadEndPage("This link is not valid.");
  if (!row.sticker_issued_at || row.sticker_issued_at + STICKER_TTL_MS < Date.now()) return deadEndPage("This link has expired. Write to simon@keeg.uk and we will send a fresh one.");
  const now = Date.now();
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = (request.headers.get("user-agent") || "").slice(0, 300);
  const sessionCode = randomToken();
  await db.prepare("UPDATE incidents SET sticker_used_at = ?, sticker_used_ip = ?, sticker_used_ua = ?, return_hash = ?, return_expires = ? WHERE id = ?")
    .bind(now, ip, ua, await sha256Hex(sessionCode), now + RETURN_TTL_MS, id).run();
  return new Response(null, { status: 302, headers: { location: `https://cap.keeg.uk/checkout?c=${sessionCode}`, "strict-transport-security": HSTS } });
}
async function checkoutNdaMark(request, env) {
  // Operator one-click status marks from the Path A notice email.
  const url = new URL(request.url);
  const id = Number(url.searchParams.get("i") || 0);
  const st = url.searchParams.get("st") || "";
  const token = url.searchParams.get("t") || "";
  if (!id || (st !== "received" && st !== "returned") || (await hmacHex(env.RESEND_API_KEY || "", `nda.${id}`)) !== token) return deadEndPage("This link is not valid.");
  const db = requireDb(env);
  const row = await db.prepare("SELECT id, email FROM incidents WHERE id = ?").bind(id).first();
  if (!row) return deadEndPage("This link is not valid.");
  await db.prepare("UPDATE incidents SET nda_status = ? WHERE id = ?").bind(st, id).run();
  await recordPatch(env, id, { step2: st === "returned" ? "NDA-completed" : "NDA-in-Process" });
  return deadEndPage(`Marked: NDA ${st} — incident #${row.id} (${row.email}).`);
}
// ---- /admin: Maintain Checkout Session Record (plan v3) ----
// The master of all transactions: one table of checkout_records,
// every field editable in place [edit / save / no save]. Gated by
// the ADMIN_KEY Worker secret (set by the operator in the dashboard).
function adminAuth(env, key) {
  if (!env.ADMIN_KEY) return { status: 503, message: "ADMIN_KEY is not set on the Worker yet. Add it under Workers → white-capsule → Settings → Variables and Secrets." };
  if (!key || key !== env.ADMIN_KEY) return { status: 401, message: "Admin key not recognized." };
  return null;
}
async function adminRecords(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const denied = adminAuth(env, String(body?.key || ""));
  if (denied) return json({ ok: false, message: denied.message }, denied.status);
  const db = requireDb(env);
  const rows = await db.prepare("SELECT * FROM checkout_records ORDER BY incident_id DESC").all();
  const records = [];
  for (const r of rows.results || []) records.push({ ...r, card_url: await cardUrlFor(env, r.incident_id) });
  return json({ ok: true, records });
}
const ADMIN_ENUMS = {
  step2: ["yet-to", "NDA-neutral", "NDA-in-Process", "NDA-completed"],
  step3: ["yet-to", "agreement-tier1", "agreement-tier2"],
  step4: ["yet-to", "deposit-succeeded", "deposit-failed"],
};
async function adminUpdate(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const denied = adminAuth(env, String(body?.key || ""));
  if (denied) return json({ ok: false, message: denied.message }, denied.status);
  const incidentId = Number(body?.incident_id || 0);
  if (!incidentId) return json({ ok: false, message: "Missing record id." }, 400);
  // Row edit sends every changed field at once in `fields`; the older
  // single-field shape (field/value) is still accepted.
  const rawFields = body?.fields && typeof body.fields === "object" ? body.fields : { [String(body?.field || "")]: body?.value };
  const patch = {};
  for (const [field, raw] of Object.entries(rawFields)) {
    if (!RECORD_COLUMNS.includes(field)) return json({ ok: false, message: `Field not editable: ${field}` }, 400);
    let value = String(raw ?? "").trim();
    if (ADMIN_ENUMS[field] && !ADMIN_ENUMS[field].includes(value)) return json({ ok: false, message: `Value not in the allowed list: ${field}` }, 400);
    if ((field === "case_id" || field === "case_key" || field === "access_endpoint") && value === "") value = null;
    if ((field === "email" || field === "code") && value === "") return json({ ok: false, message: "Email and code cannot be empty." }, 400);
    patch[field] = value;
  }
  if (!Object.keys(patch).length) return json({ ok: false, message: "Nothing to save." }, 400);
  await recordPatch(env, incidentId, patch);
  return json({ ok: true });
}
async function adminDelete(request, env) {
  // [delete row]: removes the whole session — the record, its case
  // (if any), and the incident itself — so nothing can resurrect the
  // record (the recall self-heal derives records from incidents).
  // Irreversible; the page confirms before calling.
  let body;
  try { body = await request.json(); } catch { return json({ ok: false }, 400); }
  const denied = adminAuth(env, String(body?.key || ""));
  if (denied) return json({ ok: false, message: denied.message }, denied.status);
  const incidentId = Number(body?.incident_id || 0);
  if (!incidentId) return json({ ok: false, message: "Missing record id." }, 400);
  const db = requireDb(env);
  await db.prepare("DELETE FROM cases WHERE incident_id = ?").bind(incidentId).run();
  await db.prepare("DELETE FROM checkout_records WHERE incident_id = ?").bind(incidentId).run();
  await db.prepare("DELETE FROM incidents WHERE id = ?").bind(incidentId).run();
  return json({ ok: true });
}
function adminPage() {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>White Capsule Service — Maintain Checkout Session Record</title>
<style>
  body{margin:0;background:#fdfcf9;color:#1a1a18;font-family:Inter,system-ui,sans-serif;font-size:14px;line-height:1.5}
  main{max-width:1280px;margin:0 auto;padding:0 24px 84px;box-sizing:border-box}
  h1{font-size:26px;font-weight:500;margin:36px 0 6px}
  .lead{color:#55554d;max-width:720px}
  .field{background:transparent;border:none;border-bottom:1px solid #e6e4dc;padding:9px 1px;font-size:16px;color:#1a1a18;outline:none;font-family:inherit}
  .action{display:inline-block;margin-top:14px;font:500 14px Inter,sans-serif;padding:10px 20px;border-radius:999px;border:1px solid #1a1a18;color:#fdfcf9;background:#1a1a18;cursor:pointer}
  .mini{font:500 12px Inter,sans-serif;padding:5px 12px;border-radius:999px;border:1px solid #1a1a18;background:transparent;color:#1a1a18;cursor:pointer;white-space:nowrap}
  .mini.solid{background:#1a1a18;color:#fdfcf9}
  .msg{margin-top:14px;font-size:15px}
  .msg.err{color:#b3261e}
  .scroll{overflow-x:auto;margin-top:22px}
  table{border-collapse:collapse;width:100%;min-width:1240px;font-size:13px}
  th,td{border-top:1px solid #e6e4dc;padding:8px 10px;text-align:left;vertical-align:top}
  th{font-size:11px;letter-spacing:.07em;text-transform:uppercase;color:#6b6a62;font-weight:500;white-space:nowrap}
  td .v{word-break:break-all}
  td.nowrap{white-space:nowrap}
  td.ua .v{display:block;max-width:230px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;word-break:normal}
  td input,td select{font:inherit;font-size:13px;width:100%;min-width:110px;box-sizing:border-box;padding:5px;border:1px solid #c9c7bc;background:#fff}
  tr.editing td{background:#f6f3ec}
  .ro{color:#6b6a62}
  .rowbtns{display:flex;gap:6px}
  .mini.danger{border-color:#b3261e;color:#b3261e}
</style>
</head>
<body>
<main>
  <h1>Maintain Checkout Session Record</h1>
  <p class="lead">The master of all transactions. One [edit] per row opens the whole row; [save] writes every change in it at once, [no save] discards them. The checkout pages paint from these records alone.</p>
  <div id="gate">
    <input class="field" id="admin-key" type="password" placeholder="Admin key" style="width:320px;">
    <button class="action" id="open-btn" type="button">Open →</button>
    <div class="msg" id="gate-msg" hidden></div>
  </div>
  <div class="msg" id="msg" hidden></div>
  <div class="scroll" id="table-wrap"></div>
</main>
<script>
  var FIELDS = [
    { k: "created_at", label: "Created", ro: true, fmt: "date", cls: "nowrap" },
    { k: "email", label: "Step 1 · Email" },
    { k: "code", label: "Step 1 · Code" },
    { k: "step2", label: "Step 2 · NDA", options: ["yet-to", "NDA-neutral", "NDA-in-Process", "NDA-completed"] },
    { k: "step3", label: "Step 3", options: ["yet-to", "agreement-tier1", "agreement-tier2"] },
    { k: "case_id", label: "Case ID" },
    { k: "case_key", label: "Case key" },
    { k: "step4", label: "Step 4 · Deposit", options: ["yet-to", "deposit-succeeded", "deposit-failed"] },
    { k: "access_endpoint", label: "Access endpoint" },
    { k: "stripe_amount", label: "Paid", ro: true, fmt: "usd", cls: "nowrap" },
    { k: "stripe_payment_intent", label: "Stripe PI", ro: true, cls: "ua" },
    { k: "stripe_session", label: "Stripe session", ro: true, cls: "ua" },
    { k: "sticker", label: "Sticker (A4 paste-in)", ro: true },
    { k: "card_url", label: "Checkout card", ro: true },
    { k: "ip", label: "IP", ro: true, cls: "nowrap" },
    { k: "user_agent", label: "User agent", ro: true, cls: "ua" }
  ];
  var adminKey = "";
  var records = [];
  var editingId = null;
  function show(el, text, isErr) { el.hidden = false; el.textContent = text; el.className = "msg" + (isErr ? " err" : ""); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function fmtVal(f, v) {
    if (v == null || v === "") return "—";
    if (f.fmt === "date") { try { return new Date(v).toLocaleString("en-US", { timeZone: "America/Los_Angeles" }); } catch (e) { return String(v); } }
    if (f.fmt === "usd") { return "$" + (Number(v) / 100).toFixed(2); }
    return String(v);
  }
  function render() {
    var wrap = document.getElementById("table-wrap");
    if (!records.length) { wrap.innerHTML = "<p class='msg'>No records yet.</p>"; return; }
    var html = "<table><thead><tr><th>#</th>";
    FIELDS.forEach(function (f) { html += "<th>" + f.label + "</th>"; });
    html += "<th>Row</th></tr></thead><tbody>";
    records.forEach(function (r) {
      var isEd = String(editingId) === String(r.incident_id);
      html += "<tr" + (isEd ? " class='editing'" : "") + "><td class='ro nowrap'>" + r.incident_id + "</td>";
      FIELDS.forEach(function (f) {
        var cls = f.cls ? " class='" + f.cls + "'" : "";
        var title = f.cls === "ua" && r[f.k] ? " title='" + esc(r[f.k]) + "'" : "";
        html += "<td" + cls + title + ">";
        if (isEd && !f.ro) {
          var cur = r[f.k] == null ? "" : String(r[f.k]);
          if (f.options) {
            html += "<select data-field='" + f.k + "'>" + f.options.map(function (o) { return "<option value='" + o + "'" + (o === cur ? " selected" : "") + ">" + o + "</option>"; }).join("") + "</select>";
          } else {
            html += "<input type='text' data-field='" + f.k + "' value='" + esc(cur) + "'>";
          }
        } else if (f.ro) {
          html += "<span class='v ro'>" + esc(fmtVal(f, r[f.k])) + "</span>";
        } else {
          html += "<span class='v'>" + esc(fmtVal(f, r[f.k])) + "</span>";
        }
        html += "</td>";
      });
      if (isEd) {
        html += "<td><div class='rowbtns'><button class='mini solid' data-act='save' data-id='" + r.incident_id + "'>save</button><button class='mini' data-act='cancel'>no save</button></div></td>";
      } else {
        html += "<td><div class='rowbtns'><button class='mini' data-act='edit' data-id='" + r.incident_id + "'>edit</button><button class='mini danger' data-act='del' data-id='" + r.incident_id + "'>delete row</button></div></td>";
      }
      html += "</tr>";
    });
    html += "</tbody></table>";
    wrap.innerHTML = html;
    wrap.querySelectorAll("button[data-act='edit']").forEach(function (btn) {
      btn.addEventListener("click", function () { editingId = btn.getAttribute("data-id"); render(); });
    });
    wrap.querySelectorAll("button[data-act='cancel']").forEach(function (btn) {
      btn.addEventListener("click", function () { editingId = null; render(); });
    });
    wrap.querySelectorAll("button[data-act='save']").forEach(function (btn) {
      btn.addEventListener("click", function () { saveRow(btn); });
    });
    wrap.querySelectorAll("button[data-act='del']").forEach(function (btn) {
      btn.addEventListener("click", function () { deleteRow(btn); });
    });
  }
  function deleteRow(btn) {
    var incidentId = btn.getAttribute("data-id");
    var rec = records.filter(function (x) { return String(x.incident_id) === String(incidentId); })[0];
    var label = "record #" + incidentId + " (" + (rec ? (rec.email || "") : "") + (rec && rec.case_id ? ", case " + rec.case_id : "") + ")";
    if (!confirm("Delete " + label + " and its whole session? This cannot be undone.")) return;
    var msg = document.getElementById("msg");
    fetch("/admin/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: adminKey, incident_id: Number(incidentId) }) })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (data) {
        if (data.ok) {
          records = records.filter(function (x) { return String(x.incident_id) !== String(incidentId); });
          if (String(editingId) === String(incidentId)) editingId = null;
          show(msg, "Deleted — " + label + ".");
          render();
        } else { show(msg, data.message || "Delete failed.", true); }
      })
      .catch(function () { show(msg, "Could not reach the service. Nothing was deleted.", true); });
  }
  function saveRow(btn) {
    var incidentId = btn.getAttribute("data-id");
    var tr = btn.closest("tr");
    var rec = records.filter(function (x) { return String(x.incident_id) === String(incidentId); })[0];
    var fields = {};
    tr.querySelectorAll("input[data-field],select[data-field]").forEach(function (input) {
      var k = input.getAttribute("data-field");
      var v = input.value;
      var cur = rec[k] == null ? "" : String(rec[k]);
      if (v !== cur) fields[k] = v;
    });
    var msg = document.getElementById("msg");
    if (!Object.keys(fields).length) { editingId = null; render(); show(msg, "Record #" + incidentId + " — nothing changed."); return; }
    fetch("/admin/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: adminKey, incident_id: Number(incidentId), fields: fields }) })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (data) {
        if (data.ok) {
          Object.keys(fields).forEach(function (k) { rec[k] = fields[k] === "" ? null : fields[k]; });
          editingId = null;
          show(msg, "Saved — record #" + incidentId + " (" + Object.keys(fields).join(", ") + ").");
          render();
        } else { show(msg, data.message || "Save failed.", true); }
      })
      .catch(function () { show(msg, "Could not reach the service. Nothing was saved.", true); });
  }
  document.getElementById("open-btn").addEventListener("click", function () {
    adminKey = document.getElementById("admin-key").value.trim();
    var gmsg = document.getElementById("gate-msg");
    if (!adminKey) { show(gmsg, "Enter the admin key.", true); return; }
    show(gmsg, "Loading…");
    fetch("/admin/records", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: adminKey }) })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (data) {
        if (data.ok) {
          records = data.records;
          document.getElementById("gate").hidden = true;
          try { sessionStorage.setItem("wc-admin-key", adminKey); } catch (e) {}
          render();
        } else { show(gmsg, data.message || "Could not open the records.", true); }
      })
      .catch(function () { show(gmsg, "Could not reach the service.", true); });
  });
  (function () {
    try {
      var saved = sessionStorage.getItem("wc-admin-key");
      if (saved) { document.getElementById("admin-key").value = saved; document.getElementById("open-btn").click(); }
    } catch (e) {}
  })();
</script>
</body>
</html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "strict-transport-security": HSTS } });
}

async function checkoutRecall(request, env) {
  // GET /checkout?c=<sessionOrCardCode> or ?key=<caseKey> — the
  // checkout card, painted from the session record alone (plan v3):
  // same UI as the live page. Rendition rule (2026-12-06): a step
  // that is [yet-to] renders LIVE (the client can click/input it);
  // a done step renders read-only, choices as [x] / [] text.
  const url = new URL(request.url);
  const db = requireDb(env);
  const keyParam = url.searchParams.get("key") || "";
  const codeParam = url.searchParams.get("c") || "";
  let incident = null;
  let caseRow = null;
  let returnCode = null;
  if (keyParam) {
    caseRow = await db.prepare("SELECT c.*, i.id AS inc_id FROM cases c JOIN incidents i ON i.id = c.incident_id WHERE c.case_key_hash = ?").bind(await sha256Hex(keyParam)).first();
    if (!caseRow) return deadEndPage("This link is not valid.");
    incident = await db.prepare("SELECT * FROM incidents WHERE id = ?").bind(caseRow.inc_id).first();
    if (url.searchParams.get("doc") === "agreement" && incident.consent_at) {
      const att = agreementAttachment({ email: caseRow.email, consent_at: incident.consent_at, consent_tier: incident.consent_tier, case_id: caseRow.case_id });
      const bytes = Uint8Array.from(atob(att.content), (ch) => ch.charCodeAt(0));
      return new Response(bytes, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="Agreement.pdf"`, "strict-transport-security": HSTS } });
    }
  } else if (codeParam) {
    incident = await db.prepare("SELECT * FROM incidents WHERE return_hash = ?").bind(await sha256Hex(codeParam)).first();
    let viaCard = false;
    if (!incident) {
      // The checkout card code: a read-only arrival. It never wakes a
      // live step — it only ever shows the status picture.
      incident = await db.prepare("SELECT * FROM incidents WHERE card_hash = ?").bind(await sha256Hex(codeParam)).first();
      viaCard = !!incident;
    }
    if (!incident || (incident.status !== "confirmed" && !viaCard)) return deadEndPage("This link is not valid.");
    returnCode = viaCard ? null : codeParam;
    caseRow = await db.prepare("SELECT * FROM cases WHERE incident_id = ?").bind(incident.id).first();
    if (url.searchParams.get("doc") === "agreement" && caseRow && incident.consent_at) {
      const att = agreementAttachment({ email: caseRow.email, consent_at: incident.consent_at, consent_tier: incident.consent_tier, case_id: caseRow.case_id });
      const bytes = Uint8Array.from(atob(att.content), (ch) => ch.charCodeAt(0));
      return new Response(bytes, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="Agreement.pdf"`, "strict-transport-security": HSTS } });
    }
    // No Step 2 choice yet: a SESSION arrival is the first-run
    // continuation, not a recall — serve the live page; its resume
    // flow picks the session up from the ?c= code. A CARD arrival
    // always renders the (read-only) status picture, choice or not.
    if (!incident.path && !viaCard) return env.ASSETS.fetch(request);
  } else {
    return deadEndPage("This link is not valid.");
  }
  let rec = await recordGet(env, incident.id);
  if (!rec) rec = await recordEnsure(env, incident);
  if (!rec) return deadEndPage("This link is not valid.");
  const tierFromStep3 = rec.step3 === "agreement-tier1" ? 1 : rec.step3 === "agreement-tier2" ? 2 : 0;
  const tier = tierFromStep3 || (caseRow ? caseRow.tier : 0) || incident.consent_tier || 0;
  const consented = Boolean(incident.consent_at);
  // Rendition rule (Simon's, 2026-12-06): on the checkout card, a
  // step that is [yet-to] is LIVE — the client can click/input it;
  // a done step is read-only. A card arrival carries no session, so
  // when any step is actionable the card wakes one (the sticker
  // pattern): a fresh session code is minted onto the incident and
  // embedded for the live steps' posts.
  const step2YetTo = rec.step2 === "yet-to";
  const step3YetTo = Boolean(!caseRow && rec.step3 === "yet-to");
  const step4YetTo = Boolean(!caseRow && tierFromStep3 && rec.step4 === "yet-to");
  if (!returnCode && incident.status === "confirmed" && (step2YetTo || step3YetTo || step4YetTo)) {
    const wakeCode = randomToken();
    await db.prepare("UPDATE incidents SET return_hash = ?, return_expires = ? WHERE id = ?").bind(await sha256Hex(wakeCode), Date.now() + RETURN_TTL_MS, incident.id).run();
    returnCode = wakeCode;
  }
  const liveStep2 = Boolean(returnCode && step2YetTo && incident.status === "confirmed");
  const liveStep3 = Boolean(returnCode && step3YetTo);
  const liveStep4 = Boolean(returnCode && step4YetTo);
  if ((liveStep3 || liveStep4) && (!incident.return_expires || incident.return_expires < Date.now() + 5 * 60 * 1000)) {
    // The recall visit re-arms the session so the live step can act.
    await db.prepare("UPDATE incidents SET return_expires = ? WHERE id = ?").bind(Date.now() + RETURN_TTL_MS, incident.id).run();
  }
  const mark = (on) => (on ? "[x]" : "[]");
  const ndaLine = `${mark(rec.step2 !== "NDA-neutral")} NDA first — Client sends the NDA; Service Provider returns it executed. Then the Engagement${rec.step2 !== "NDA-neutral" ? ` (status: ${escHtml(rec.step2)})` : ""}`;
  const directLine = `${mark(rec.step2 === "NDA-neutral")} Sign the Engagement directly`;
  const agreement = tier ? { title: AGREEMENT_TITLE, intro: AGREEMENT_INTRO } : null;
  const fee = tier === 1 ? 500 : tier === 2 ? 1000 : 0;
  const docKey = keyParam || rec.case_key || "";
  const docHref = docKey ? `/checkout?key=${encodeURIComponent(docKey)}&doc=agreement` : (returnCode && caseRow ? `/checkout?c=${encodeURIComponent(returnCode)}&doc=agreement` : "");
  const step3Readonly = `
      <div class="msg">${mark(tier === 1)} Tier 1 — source documents under 50 pages — <b>$500</b></div>
      <div class="msg">${mark(tier === 2)} Tier 2 — source documents over 50 pages — <b>$1,000</b></div>
      ${agreement ? `<div style="font-size:15px; line-height:1.6; max-width:900px; margin-top:18px;"><div style="font-size:17px; font-weight:500; margin-bottom:4px;">${escHtml(agreement.title)}</div><div style="color:var(--mut);">${escHtml(agreement.intro)}</div></div>` : ""}
      <div class="msg" style="margin-top:18px;">${mark(consented)} I consent to the above agreement.${consented ? " (checked)" : ""}</div>
      ${caseRow ? `<div class="msg">Project Case ID — <b>${escHtml(caseRow.case_id)}</b>${docHref ? ` · <a href="${docHref}" style="color:#111;">Agreement.pdf</a>` : ""}</div>` : ""}
      ${rec.step2 === "NDA-in-Process" && rec.step3 === "yet-to" ? `<div class="msg" style="color:var(--mut);">Please close this page now. The next step arrives by email.</div>` : ""}`;
  const step3Live = `
      <label style="display:block; font-size:16px; padding:9px 0; cursor:pointer;">
        <input type="radio" name="rctier" value="1" style="margin-right:8px;">Tier 1 — source documents under 50 pages — <b>$500</b>
      </label>
      <label style="display:block; font-size:16px; padding:9px 0; cursor:pointer;">
        <input type="radio" name="rctier" value="2" style="margin-right:8px;">Tier 2 — source documents over 50 pages — <b>$1,000</b>
      </label>
      <div id="rc-agreement" style="font-size:15px; line-height:1.6; max-width:900px; margin-top:18px;">Select your tier above — the agreement will show its pricing.</div>
      ${rec.step2 === "NDA-completed" ? `<div class="msg" style="margin-top:18px;">The NDA is completed — the Engagement can be signed now.</div>` : ""}
      ${rec.step2 === "NDA-in-Process" ? `<div class="msg" style="margin-top:18px;">The NDA is in process. The Engagement can be signed now.</div>` : ""}
      <label style="display:block; margin-top:22px; font-size:16px; cursor:pointer;">
        <input type="checkbox" id="rc-consent" style="margin-right:8px;">I consent to the above agreement.
      </label>
      <button class="action" id="rc-btn" type="button" disabled>Continue →</button>
      <div class="msg" id="rc-msg" hidden></div>`;
  const step2Live = `
      <label style="display:block; font-size:16px; padding:9px 0; cursor:pointer;">
        <input type="radio" name="rcpath" value="B" style="margin-right:8px;">Sign the Engagement directly
      </label>
      <label style="display:block; font-size:16px; padding:9px 0; cursor:pointer;">
        <input type="radio" name="rcpath" value="A" style="margin-right:8px;">NDA first — Client sends the NDA; Service Provider returns it executed. Then the Engagement
      </label>
      <button class="action" id="rc-path-btn" type="button" disabled>Continue →</button>
      <div class="msg" id="rc-path-msg" hidden></div>`;
  const stripeLinks = { 1: "https://buy.stripe.com/9B6aEWcmFc6SdmL9F1c7u01", 2: "https://buy.stripe.com/14A00i9at3Am5Uj9F1c7u02" };
  const step4Body = caseRow
    ? `<div class="msg">Deposit received — Project Case ID <b>${escHtml(caseRow.case_id)}</b></div>
      ${rec.stripe_amount != null ? `<div class="msg">Paid — <b>$${(Number(rec.stripe_amount) / 100).toFixed(2)}</b> via Stripe</div>` : ""}
      <div class="msg">Access endpoint: <b>${escHtml(rec.access_endpoint || `https://${caseRow.case_id}.keeg.uk/`)}</b></div>
      <div class="msg" style="color:var(--mut);">Everything from here arrives by email at your registered address.</div>`
    : liveStep4
      ? `<div class="msg">Tier ${tier} — deposit due now: <b>$${(fee / 2).toFixed(2)}</b> (50% of $${fee.toFixed(2)}).</div>
      <a class="action" href="${stripeLinks[tier]}?prefilled_email=${encodeURIComponent(rec.email)}&client_reference_id=${encodeURIComponent(returnCode)}">Make 50% Deposit now →</a> <a id="wc-test-pay" href="https://buy.stripe.com/6oU14m9atb2O82r7wTc7u00?prefilled_email=${encodeURIComponent(rec.email)}&client_reference_id=${encodeURIComponent(returnCode)}" style="font-size:13px;opacity:.45;margin-left:6px;text-decoration:none">&#128138;</a>`
      : `<div class="msg">Deposit — (status: ${escHtml(rec.step4)})</div>`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<title>White Capsule Service — Order Now</title>
<style>
  :root{ --mut:#6b6a62; }
  body{margin:0;background:#fdfcf9;color:#1a1a18;font-family:Inter,system-ui,sans-serif;font-size:16px;line-height:1.6;font-weight:400}
  main{max-width:960px;margin:0 auto;padding:0 32px 84px;box-sizing:border-box}
  .hd{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px;padding:28px 0 8px}
  .lg{font-weight:600;color:#1a1a18;text-decoration:none}
  .nv{display:flex;gap:28px}
  .nv a{color:#6b6a62;text-decoration:none;font-size:14px;padding:6px 0;border-bottom:1.5px solid transparent}
  .band{border-top:1px solid #e6e4dc;padding:40px 0;display:grid;grid-template-columns:200px 1fr;gap:24px 48px}
  .band:last-of-type{border-bottom:1px solid #e6e4dc}
  .num{font-size:28px;font-weight:500;line-height:1.1;color:#6b6a62}
  .band.active .num{color:#1a1a18}
  .kicker{font-size:13px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#6b6a62;margin-bottom:5px}
  .name{font-size:22px;font-weight:500}
  .one{font-size:16px;color:#55554d;margin-top:6px;line-height:1.6}
  .detail{grid-column:2;margin-top:16px}
  .action{display:inline-block;margin-top:20px;font:500 15px Inter,sans-serif;padding:12px 22px;border-radius:999px;border:1px solid #1a1a18;color:#fdfcf9;background:#1a1a18;cursor:pointer;text-decoration:none}
  .action[disabled]{opacity:.45;cursor:default}
  .msg{margin-top:16px;font-size:16px;line-height:1.6;max-width:780px}
  .quiet{opacity:.55}
  @media (max-width:700px){ main{padding:0 16px 56px} .band{grid-template-columns:1fr;gap:6px;padding:28px 0} .num{font-size:22px} .name{font-size:20px} .detail{grid-column:1} }
</style>
</head>
<body>
<main>
  <div class="hd"><a class="lg" href="/">White Capsule Service</a><nav class="nv"><a href="/">Home</a><a href="/demo">Demo</a><a href="/pricing">Pricing</a><a href="/checkout">Order Now</a><a href="/contact">Contact</a></nav></div>

  <section class="band">
    <div class="num">1</div>
    <div>
      <div class="kicker">STEP 1</div>
      <div class="name">Open an Account</div>
      <div class="one">Email registration, confirmed by email. This address is your delivery and service address — everything is sent here.</div>
    </div>
    <div class="detail">
      ${incident.status === "confirmed" ? `<div class="msg">Confirmed — <b>${escHtml(rec.email)}</b></div>
      <div class="msg" style="color:var(--mut);">Step 1 is complete.</div>` : `<div class="msg">Registered — <b>${escHtml(rec.email)}</b></div>
      <div class="msg" style="color:var(--mut);">Step 1 is waiting: enter the 3-digit code from the email on the Order Now page.</div>`}
    </div>
  </section>

  <section class="band${liveStep2 ? " active" : ""}">
    <div class="num">2</div>
    <div>
      <div class="kicker">STEP 2</div>
      <div class="name">NDA or not</div>
      <div class="one">Two ways to proceed — straight to the Engagement, or NDA first.</div>
    </div>
    <div class="detail">${liveStep2 ? step2Live : `
      <div class="msg">${directLine}</div>
      <div class="msg">${ndaLine}</div>
      <div class="msg" style="color:var(--mut);">${rec.step2 === "yet-to" ? "Step 2 — yet to." : "Step 2 is complete."}</div>`}
    </div>
  </section>

  <section class="band${liveStep3 ? " active" : ""}">
    <div class="num">3</div>
    <div>
      <div class="kicker">STEP 3</div>
      <div class="name">Continue</div>
      <div class="one">Follows the choice you made in Step 2.</div>
    </div>
    <div class="detail">${liveStep3 ? step3Live : step3Readonly}</div>
  </section>

  <section class="band${caseRow || liveStep4 ? "" : " quiet"}${liveStep4 ? " active" : ""}">
    <div class="num">4</div>
    <div>
      <div class="kicker">STEP 4</div>
      <div class="name">Submit &amp; Deposit</div>
      <div class="one">The 50% deposit for your tier, by card.</div>
    </div>
    <div class="detail">${step4Body}</div>
  </section>
</main>
${liveStep3 ? `<script>
  (function () {
    var code = ${JSON.stringify(returnCode)};
    var selTier = null;
    var box = document.getElementById("rc-consent");
    var btn = document.getElementById("rc-btn");
    var msg = document.getElementById("rc-msg");
    function gate() { btn.disabled = !(box.checked && selTier); }
    document.querySelectorAll('input[name="rctier"]').forEach(function (r) {
      r.addEventListener("change", function () {
        selTier = Number(r.value);
        fetch("/checkout/agreement?tier=" + selTier).then(function (res) { return res.json(); }).then(function (data) {
          var html = '<div style="font-size:17px; font-weight:500; margin-bottom:4px;">' + data.title + "</div>";
          html += '<div style="color:var(--mut); margin-bottom:10px;">' + data.intro + "</div>";
          html += data.clauses.map(function (c) { return '<p style="margin:0 0 8px;"><b style="font-weight:500;">' + c.n + ". " + c.h + ".</b> " + c.b + "</p>"; }).join("");
          html += '<div style="color:var(--mut);">Version ' + data.version + "</div>";
          document.getElementById("rc-agreement").innerHTML = html;
        }).catch(function () {});
        gate();
      });
    });
    box.addEventListener("change", gate);
    btn.addEventListener("click", function () {
      btn.disabled = true;
      msg.hidden = false; msg.textContent = "Recording your consent…";
      fetch("/checkout/consent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code, agree: true, tier: selTier }) })
        .then(function (res) { return res.json().catch(function () { return {}; }); })
        .then(function (data) {
          if (data.ok) { try { sessionStorage.setItem("wc-checkout-code", code); } catch (e) {} location.reload(); }
          else { msg.textContent = data.message || "Something went wrong. Please try again."; btn.disabled = false; }
        })
        .catch(function () { msg.textContent = "Could not reach the service. Please try again."; btn.disabled = false; });
    });
  })();
</script>` : ""}
${liveStep2 ? `<script>
  (function () {
    var code = ${JSON.stringify(returnCode)};
    var btn = document.getElementById("rc-path-btn");
    var msg = document.getElementById("rc-path-msg");
    function picked() { var r = document.querySelector('input[name="rcpath"]:checked'); return r ? r.value : null; }
    document.querySelectorAll('input[name="rcpath"]').forEach(function (r) {
      r.addEventListener("change", function () { btn.disabled = !picked(); });
    });
    btn.addEventListener("click", function () {
      var p = picked(); if (!p) return;
      btn.disabled = true;
      msg.hidden = false; msg.textContent = "Saving your choice…";
      fetch("/checkout/path", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code, path: p }) })
        .then(function (res) { return res.json().catch(function () { return {}; }); })
        .then(function (data) {
          if (data.ok) { location.reload(); }
          else { msg.textContent = data.message || "Something went wrong. Please try again."; btn.disabled = false; }
        })
        .catch(function () { msg.textContent = "Could not reach the service. Please try again."; btn.disabled = false; });
    });
  })();
</script>` : ""}
</body>
</html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "strict-transport-security": HSTS } });
}

// ---- Checkout Step 3: deposit via Stripe Payment Link; a paid deposit opens a case ----
function mintCaseId(email, digits) {
  // Simon's naming rule (2026-12-06): every case is pc<3-digit code> —
  // pc747 for code 747. The public capsule is https://pc747.keeg.uk;
  // the case name is the DNA of the checkout page and the capsule's
  // name card alike. (Cases opened before this rule keep their IDs.)
  return `pc${digits}`;
}
function timeDigits(ms) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const get = (t) => (parts.find((x) => x.type === t) || {}).value || "00";
  return `${get("hour")}${get("minute")}`;
}
async function sendCaseEmail(env, row, attachment) {
  // Mail 3a: thank-you for the payment, with the stamped Agreement PDF.
  const text = [
    "Thank you for your payment. Your 50% deposit is received, and your White Capsule project is now a case.",
    "",
    `Project Case ID: ${row.case_id}`,
    `Tier: ${row.tier} — fee $${row.fee}.00 · deposit paid $${row.deposit}.00 · balance $${row.fee - row.deposit}.00 due on your approval of the draft`,
    ...(row.case_url ? [`Your case page — your agreement, deposit and next steps live here: ${row.case_url}`] : []),
    ...(row.via_sticker ? [`Your case page opens from the personal link in the NDA return email — keep it. That same link is the key to your capsule if you choose a Private Capsule; your public capsule address is https://${row.case_id}.keeg.uk.`] : []),
    ...(row.card_url ? [`Your checkout card — check the status of your order at any time: ${row.card_url}`] : []),
    ...(attachment ? ["", "Your Short-Form Service Agreement is attached (Agreement.pdf), stamped with your Project Case ID and your capsule endpoint."] : []),
    "",
    "A second email follows with the next steps.",
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
    "Simon - 619-837-5544",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [row.email], bcc: ["99.cent.bagel@gmail.com"], subject: `Thank you for your payment — Case ${row.case_id}`, text, ...(attachment ? { attachments: [attachment] } : {}) }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
async function sendMail3b(env, row) {
  // Mail 3b: provide source documents + pick the view mode (Open / Private).
  const text = [
    "Hi,",
    "",
    "Your deposit is in and your project is open. Two things from you start the work:",
    "",
    "1. Provide your source documents",
    "Reply to this email with the documents attached — white papers, datasheets, manuals, the material your capsule is built from. We build only from what you provide.",
    "",
    "2. How should your audience reach the Capsule? Pick one:",
    "",
    "[ ] Open Capsule — a plain address, no key. Anyone can visit it and connect an agent.",
    "",
    "[ ] Private Capsule — a long address carrying a secret key. Anyone who has the full address can get in and connect an agent; without it, the capsule stays closed.",
    "",
    "Write Open or Private at the top of your reply, with the documents attached. You can change the mode later by writing to us.",
    "",
    "Once we have both, we build the draft and write back within a few days.",
    ...(row.card_url ? ["", `Your checkout card — check the status of your order at any time: ${row.card_url}`] : []),
    "",
    "White Capsule Service",
    "Turning White Papers into Agent-Ready Knowledge and Engineering Sandboxes",
    "Simon - 619-837-5544",
  ].join("\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: CHECKOUT_FROM, to: [row.email], bcc: ["99.cent.bagel@gmail.com"], subject: `Case ${row.case_id} — provide your source documents, and pick Open or Private`, text }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}
function depositPage(title, lines, backCode) {
  const back = backCode ? `<p style="margin-top:22px;"><a href="/checkout?c=${backCode}" style="color:#111;">Back to Order Now →</a></p>` : "";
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
  const incident = await db.prepare("SELECT id, email, project_code, consent_at, consent_tier, sticker_hash, card_hash FROM incidents WHERE return_hash = ?").bind(refHash).first();
  if (!incident) return depositPage("We could not match that payment to a checkout.", ["Please contact White Capsule Service with your Stripe receipt."], null);
  if (sess.payment_status !== "paid") {
    await recordPatch(env, incident.id, { step4: "deposit-failed" });
    return depositPage("That payment is not complete.", ["No case has been opened. You can return to the checkout and try again."], ref);
  }
  const existing = await db.prepare("SELECT case_id FROM cases WHERE stripe_session = ?").bind(sessionId).first();
  if (existing) return depositPage("Thank you for your order.", [`Your Project Case ID is <b>${existing.case_id}</b> — a copy is in your email, with your agreement attached.`, "Please close this page now. You don't need this page anymore — all future instructions will be delivered to your registered email."], null);
  const amount = Number(sess.amount_total || 0);
  const LINK_TIERS = { plink_1UikWLB232PhnI4m3rUghfBT: 1, plink_1Uip3WB232PhnI4mWv17evX5: 1, plink_1Uip4kB232PhnI4mQiK8a8Qa: 2 };
  const tier = LINK_TIERS[String(sess.payment_link || "")] || (amount === 25000 ? 1 : amount === 50000 ? 2 : 0);
  if (!tier) return depositPage("That payment amount does not match a tier.", ["No case has been opened. Please contact White Capsule Service."], ref);
  const fee = tier === 1 ? 500 : 1000;
  const deposit = fee / 2;
  const now = Date.now();
  let caseId = mintCaseId(incident.email, incident.project_code || timeDigits(now).slice(-3));
  const clash = await db.prepare("SELECT id FROM cases WHERE case_id = ?").bind(caseId).first();
  if (clash) caseId = `${caseId}${incident.id}`;
  // Key sync (Simon's rule, 2026-12-06): the checkout key and the
  // capsule key are one DNA. A Path A client's sticker IS the case
  // key — its hash moves over, and the sticker (already in the
  // client's hands from the NDA return email) opens the case page
  // now and the Private Capsule later. A Path B client gets a fresh
  // key minted here, printed on this page and in Mail 3a. The public
  // capsule is https://<case_id>.keeg.uk, no key.
  const synced = !!incident.sticker_hash;
  const caseKey = synced ? null : key128();
  const caseKeyHash = synced ? incident.sticker_hash : await sha256Hex(caseKey);
  const caseUrl = caseKey ? `https://cap.keeg.uk/checkout?key=${caseKey}` : null;
  await db.prepare("INSERT INTO cases (incident_id, case_id, email, tier, fee, deposit, stripe_session, status, paid_at, created_at, case_key_hash) VALUES (?, ?, ?, ?, ?, ?, ?, 'deposit_paid', ?, ?, ?)").bind(incident.id, caseId, incident.email, tier, fee, deposit, sessionId, now, now, caseKeyHash).run();
  // Stripe success writes the Stripe data onto the checkout card
  // (Simon's word, 2026-12-06): session, payment intent, the amount
  // actually paid, currency, and the payment link used.
  await recordPatch(env, incident.id, { case_id: caseId, ...(caseKey ? { case_key: caseKey } : {}), step4: "deposit-succeeded", access_endpoint: `https://${caseId}.keeg.uk/`, stripe_session: sessionId, stripe_payment_intent: sess.payment_intent || null, stripe_amount: amount, stripe_currency: sess.currency || null, stripe_link: sess.payment_link || null });
  let attachment = null;
  if (incident.consent_at) {
    try { attachment = agreementAttachment({ email: incident.email, consent_at: incident.consent_at, consent_tier: incident.consent_tier, case_id: caseId }); } catch { /* the case email still goes out */ }
  }
  // Every client email carries the checkout card URL. Legacy
  // incidents (registered before the card existed) get their
  // card_hash set here so the link in these emails resolves.
  const cardUrl = await cardUrlFor(env, incident.id);
  if (!incident.card_hash) {
    await db.prepare("UPDATE incidents SET card_hash = ? WHERE id = ?").bind(await sha256Hex(cardUrl.split("?c=")[1]), incident.id).run();
  }
  try { await sendCaseEmail(env, { case_id: caseId, email: incident.email, tier, fee, deposit, case_url: caseUrl, via_sticker: synced, card_url: cardUrl }, attachment); } catch { /* the case stands; the ID is on this page */ }
  try { await sendMail3b(env, { case_id: caseId, email: incident.email, card_url: cardUrl }); } catch { /* mail 3b can be re-sent by hand; the case stands */ }
  const doorLine = caseUrl
    ? `Your case page — keep this link, it is your door back to your agreement, deposit and next steps: <a href="${caseUrl}" style="color:#111;">${caseUrl}</a>`
    : `Your case page opens from the personal link in the NDA return email — that same link is the key to your capsule if you choose a Private Capsule. Your public capsule address is <b>https://${caseId}.keeg.uk</b>.`;
  return depositPage("Thank you for your order.", [`Your Project Case ID is <b>${caseId}</b> — a copy is in your email, with your agreement attached.`, doorLine, "Please close this page now. You don't need this page anymore — all future instructions will be delivered to your registered email."], null);
}

async function contactSubmit(request, env) {
  const back = (q) => new Response(null, { status: 303, headers: { location: `/contact?${q}`, "strict-transport-security": HSTS } });
  if (!env.RESEND_API_KEY) return back("error=1");
  let form;
  try { form = await request.formData(); } catch { return back("error=1"); }
  if (String(form.get("website") || "")) return back("sent=1"); // honeypot: a bot filled the hidden field — pretend success, send nothing
  const name = String(form.get("name") || "").trim().slice(0, 100);
  const email = String(form.get("email") || "").trim().toLowerCase();
  const message = String(form.get("message") || "").trim().slice(0, 5000);
  if (!name || !message || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return back("error=1");
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: "White Capsule Service <form@keeg.uk>",
        // Direct to the mailbox behind simon@keeg.uk: mail sent TO simon@keeg.uk
        // passes through Cloudflare Email Routing, and Gmail spam-folders the
        // routed copies (verified 2026-12-07 — direct sends land in Inbox).
        to: ["presenter.simon@gmail.com"],
        reply_to: email,
        subject: `Contact form — ${name}`,
        text: [`Name: ${name}`, `Email: ${email}`, "", message].join("\n"),
      }),
    });
    if (!res.ok) return back("error=1");
  } catch { return back("error=1"); }
  return back("sent=1");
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
    if (url.pathname === "/demo" && request.method === "GET") {
      const page = env.ASSETS ? await env.ASSETS.fetch(new URL("/demo.html", url.origin)) : null;
      if (page) {
        const headers = new Headers(page.headers);
        headers.set("strict-transport-security", HSTS);
        return new Response(page.body, { status: 200, headers });
      }
      return json({ error: "Not found" }, 404);
    }
    if (url.pathname === "/contact" && request.method === "POST") return contactSubmit(request, env);
    if (url.pathname === "/contact" && request.method === "GET") {
      const page = env.ASSETS ? await env.ASSETS.fetch(new URL("/contact.html", url.origin)) : null;
      if (page) {
        const headers = new Headers(page.headers);
        headers.set("strict-transport-security", HSTS);
        const sent = url.searchParams.get("sent") === "1";
        const error = url.searchParams.get("error") === "1";
        if (sent || error) {
          const note = sent
            ? `<p style="color:#2f5d50;font-weight:500;margin:16px 0 0">Thank you — your message has been sent.</p>`
            : `<p style="color:#9a3b2e;font-weight:500;margin:16px 0 0">Something went wrong — please try again, or text me instead.</p>`;
          const html = (await page.text()).replace(`<p class="lead">Feel free to contact me.</p>`, `<p class="lead">Feel free to contact me.</p>` + note);
          return new Response(html, { status: 200, headers });
        }
        return new Response(page.body, { status: 200, headers });
      }
      return json({ error: "Not found" }, 404);
    }
    if (url.pathname === "/pricing" && request.method === "GET") {
      const page = env.ASSETS ? await env.ASSETS.fetch(new URL("/pricing.html", url.origin)) : null;
      if (page) {
        const headers = new Headers(page.headers);
        headers.set("strict-transport-security", HSTS);
        return new Response(page.body, { status: 200, headers });
      }
      return json({ error: "Not found" }, 404);
    }
    if (url.pathname === "/checkout" && request.method === "GET" && url.searchParams.has("s")) {
      try { return await checkoutSticker(request, env); }
      catch (error) { return deadEndPage("Something went wrong. Write to simon@keeg.uk."); }
    }
    if (url.pathname === "/checkout" && request.method === "GET" && (url.searchParams.has("key") || url.searchParams.has("c"))) {
      try { return await checkoutRecall(request, env); }
      catch (error) { return deadEndPage("Something went wrong. Write to simon@keeg.uk."); }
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
    if (url.pathname === "/checkout/verify") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutVerify(request, env); }
      catch (error) { return json({ ok: false, message: `Verification failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/resume") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutResume(request, env); }
      catch (error) { return json({ ok: false, message: `Resume failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/agreement") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      const t = Number(url.searchParams.get("tier") || 0);
      const tier = t === 1 || t === 2 ? t : null;
      return json({ title: AGREEMENT_TITLE, intro: AGREEMENT_INTRO, version: AGREEMENT_VERSION, tier, clauses: clausesFor(tier).map(([h, b], i) => ({ n: i + 1, h, b })) });
    }
    if (url.pathname === "/checkout/consent") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutConsent(request, env); }
      catch (error) { return json({ ok: false, message: `Consent failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/path") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutPath(request, env); }
      catch (error) { return json({ ok: false, message: `Path choice failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/checkout/nda-mark") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      try { return await checkoutNdaMark(request, env); }
      catch (error) { return deadEndPage("Something went wrong. Write to simon@keeg.uk."); }
    }
    if (url.pathname === "/replymail" || url.pathname.startsWith("/replymail/")) {
      // Retired 2026-12-06 (plan v3): /admin is the master console now.
      return new Response("Not found", { status: 404, headers: { "strict-transport-security": HSTS } });
    }
    if (url.pathname === "/admin") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return adminPage();
    }
    if (url.pathname === "/admin/records") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await adminRecords(request, env); }
      catch (error) { return json({ ok: false, message: `Records failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/admin/update") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await adminUpdate(request, env); }
      catch (error) { return json({ ok: false, message: `Update failed: ${error?.message || String(error)}` }, 500); }
    }
    if (url.pathname === "/admin/delete") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      try { return await adminDelete(request, env); }
      catch (error) { return json({ ok: false, message: `Delete failed: ${error?.message || String(error)}` }, 500); }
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
