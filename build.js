#!/usr/bin/env node
// Builds the site into ./public
//   - reads study-guide chapters from content/chapters/*.html
//   - reads quiz questions from content/quiz_*.json
//   - builds a search index
//   - encrypts everything with SITE_PASSWORD (AES-256-GCM, PBKDF2-SHA256)
//   - copies the app shell from ./src
//
// Usage:  SITE_PASSWORD="your password" node build.js
// On Netlify, set SITE_PASSWORD under Site settings > Environment variables.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const OUT = path.join(ROOT, "public");
const PASSWORD = process.env.SITE_PASSWORD;
const ITER = 250000;

// --plain <dir> : write unencrypted data.json + media into <dir> (for hosts that already restrict access)
const plainIdx = process.argv.indexOf("--plain");
const PLAIN_DIR = plainIdx > -1 ? path.resolve(process.argv[plainIdx + 1] || "plain") : null;

if (!PLAIN_DIR && (!PASSWORD || PASSWORD.length < 8)) {
  console.error("\n  SITE_PASSWORD is missing or shorter than 8 characters.");
  console.error('  Run:  SITE_PASSWORD="your password" node build.js\n');
  process.exit(1);
}

const decode = (s) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
   .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
const stripTags = (s) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// ---------- chapters ----------
const chDir = path.join(ROOT, "content", "chapters");
const files = fs.readdirSync(chDir).filter((f) => /^ch\d+\.html$/.test(f)).sort();
// guides outside the Sourcebook (e.g. POBR): content/guides.json + content/guides/<slug>.html + media/pdf/<pdf>
const guidesPath = path.join(ROOT, "content", "guides.json");
const guides = fs.existsSync(guidesPath) ? JSON.parse(fs.readFileSync(guidesPath, "utf8")) : [];
const chapters = [];
const sections = [];

for (const f of [...files, ...guides]) {
  const guide = typeof f === "object" ? f : null;
  const n = guide ? guide.n : parseInt(f.match(/\d+/)[0], 10);
  let html = fs.readFileSync(guide ? path.join(ROOT, "content", "guides", guide.slug + ".html") : path.join(chDir, f), "utf8");

  const h1 = html.match(/<h1>([\s\S]*?)<\/h1>/);
  const title = guide ? guide.title : h1 ? stripTags(h1[1]) : `Chapter ${n}`;

  // drop print-only header/footer pieces
  html = html
    .replace(/<h1>[\s\S]*?<\/h1>/, "")
    .replace(/<div class="sub">[\s\S]*?<\/div>/, "")
    .replace(/<div class="legend">[\s\S]*?<\/div>/, "")
    .replace(/<div class="toc">[\s\S]*?<\/div>/, "")
    .replace(/<div class="foot">[\s\S]*?<\/div>/, "")
    .replace(/\sstyle="[^"]*"/g, "");

  // give every h2/h3 an id; collect TOC + search sections
  const toc = [];
  let i = 0;
  html = html.replace(/<(h2|h3)>([\s\S]*?)<\/\1>/g, (m, tag, inner) => {
    const id = `${guide ? guide.slug : "c" + n}-s${++i}`;
    toc.push({ id, level: tag === "h2" ? 2 : 3, text: stripTags(inner) });
    return `<${tag} id="${id}">${inner}</${tag}>`;
  });

  // split into searchable sections at each heading
  const parts = html.split(/(?=<h[23] id=")/);
  let currentH2 = "";
  for (const part of parts) {
    const hm = part.match(/^<(h[23]) id="([^"]+)">([\s\S]*?)<\/h[23]>/);
    if (!hm) continue;
    const heading = stripTags(hm[3]);
    if (hm[1] === "h2") currentH2 = heading;
    const body = stripTags(part.slice(hm[0].length));
    sections.push({
      ch: n,
      id: hm[2],
      title: heading,
      parent: hm[1] === "h3" ? currentH2 : "",
      text: body,
    });
  }

  chapters.push({ n, title, ...guide, html: html.trim(), toc });
}

// ---------- quiz ----------
const quiz = [];
for (const f of fs.readdirSync(path.join(ROOT, "content")).filter((f) => /^quiz.*\.json$/.test(f)).sort()) {
  quiz.push(...JSON.parse(fs.readFileSync(path.join(ROOT, "content", f), "utf8")));
}

// ---------- policy manual ----------
const polPath = path.join(ROOT, "content", "policy.json");
const policies = [];
if (fs.existsSync(polPath)) {
  for (const p of JSON.parse(fs.readFileSync(polPath, "utf8"))) {
    const m = p.chapter.match(/^Chapter (\d+)\s*-\s*(.*)$/);
    const pch = m ? +m[1] : 0, pchName = m ? m[2] : p.chapter;
    policies.push({ num: p.num, title: p.title, pch, pchName, key: p.key, detail: p.detail });
    sections.push({ ch: 0, pol: p.num, id: "p" + p.num, title: p.num + " · " + p.title, parent: "Policy Ch. " + pch + " · " + pchName,
      text: stripTags(p.key + " " + p.detail) });
    for (const q of p.quiz) quiz.push({ q: q.q, a: q.a, c: q.c, why: q.why, pol: p.num, pch });
  }
}
// policy manual PDFs (media/pdf-pm/*.pdf)
const pmDir = path.join(ROOT, "media", "pdf-pm");
const pmPdfs = fs.existsSync(pmDir) ? fs.readdirSync(pmDir).filter((f) => f.endsWith(".pdf")).sort().reverse().map((f) => {
  const buf = fs.readFileSync(path.join(pmDir, f), "latin1");
  const pages = (buf.match(/\/Type\s*\/Page[^s]/g) || []).length;
  return { pdf: f, title: /Key_Points/.test(f) ? "Key Points" : "Detailed Study Guide (with practice questions)", pages };
}) : [];
// Policy Manual guides (e.g. Highlights) also appear with the Policy Manual PDFs; their file lives in media/pdf
pmPdfs.splice(Math.min(1, pmPdfs.length), 0, ...guides.filter((g) => g.pm).map((g) => ({ pdf: g.pdf, title: g.title, pages: g.pages, slug: g.slug, guide: true })));

// ---------- listen & watch episodes (POBR, Policy Manual) ----------
const epPath = path.join(ROOT, "content", "episodes.json");
const episodes = fs.existsSync(epPath) ? JSON.parse(fs.readFileSync(epPath, "utf8")) : [];

// ---------- media manifest ----------
const mediaPath = path.join(ROOT, "content", "media.json");
const media = fs.existsSync(mediaPath) ? JSON.parse(fs.readFileSync(mediaPath, "utf8")) : [];

const payload = JSON.stringify({ built: new Date().toISOString(), chapters, sections, quiz, media, policies, pmPdfs, episodes });

if (PLAIN_DIR) {
  fs.rmSync(PLAIN_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(PLAIN_DIR, "audio"), { recursive: true });
  fs.mkdirSync(path.join(PLAIN_DIR, "pdf"), { recursive: true });
  fs.writeFileSync(path.join(PLAIN_DIR, "data.json"), payload);
  for (const item of media) {
    fs.copyFileSync(path.join(ROOT, "media", "pdf", item.pdf), path.join(PLAIN_DIR, "pdf", item.pdf));
    fs.copyFileSync(path.join(ROOT, "media", "audio", item.audio), path.join(PLAIN_DIR, "audio", item.audio));
  }
  for (const item of guides) fs.copyFileSync(path.join(ROOT, "media", "pdf", item.pdf), path.join(PLAIN_DIR, "pdf", item.pdf));
  for (const item of pmPdfs) if (!item.guide) fs.copyFileSync(path.join(pmDir, item.pdf), path.join(PLAIN_DIR, "pdf", item.pdf));
  for (const ep of episodes) if (!media.some((m) => m.audio === ep.audio)) fs.copyFileSync(path.join(ROOT, "media", "audio", ep.audio), path.join(PLAIN_DIR, "audio", ep.audio));
  for (const f of fs.readdirSync(path.join(ROOT, "src"))) fs.copyFileSync(path.join(ROOT, "src", f), path.join(PLAIN_DIR, f));
  console.log(`Plain build: ${chapters.length} chapters, ${quiz.length} questions, ${media.length * 2} media files -> ${PLAIN_DIR}`);
  process.exit(0);
}

// ---------- encrypt ----------
const salt = crypto.randomBytes(16);
const iv = crypto.randomBytes(12);
const key = crypto.pbkdf2Sync(PASSWORD, salt, ITER, 32, "sha256");
const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
const ct = Buffer.concat([cipher.update(payload, "utf8"), cipher.final(), cipher.getAuthTag()]);

// ---------- write output ----------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, "src"))) {
  fs.copyFileSync(path.join(ROOT, "src", f), path.join(OUT, f));
}
fs.writeFileSync(
  path.join(OUT, "data.enc.json"),
  JSON.stringify({ v: 1, iter: ITER, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64") })
);

// ---------- encrypt media (PDFs + audio) ----------
// each file -> public/m/<name>.enc  =  12-byte IV + AES-GCM ciphertext (+tag)
fs.mkdirSync(path.join(OUT, "m"), { recursive: true });
let mediaCount = 0, mediaBytes = 0;
for (const item of [...media, ...guides, ...episodes.filter((e) => !media.some((m) => m.audio === e.audio)).map((e) => ({ audio: e.audio }))]) {
  for (const [dir, name] of [["pdf", item.pdf], ["audio", item.audio]]) {
    if (!name) continue;
    const src = path.join(ROOT, "media", dir, name);
    if (!fs.existsSync(src)) { console.warn("  missing media file:", src); continue; }
    const fiv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key, fiv);
    const buf = Buffer.concat([fiv, c.update(fs.readFileSync(src)), c.final(), c.getAuthTag()]);
    fs.writeFileSync(path.join(OUT, "m", name + ".enc"), buf);
    mediaCount++; mediaBytes += buf.length;
  }
}
for (const item of pmPdfs) {
  if (item.guide) continue;   // already encrypted with the guides
  const fiv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, fiv);
  const buf = Buffer.concat([fiv, c.update(fs.readFileSync(path.join(pmDir, item.pdf))), c.final(), c.getAuthTag()]);
  fs.writeFileSync(path.join(OUT, "m", item.pdf + ".enc"), buf);
  mediaCount++; mediaBytes += buf.length;
}
console.log(`Encrypted ${mediaCount} media files (${(mediaBytes / 1048576).toFixed(1)} MB)`);

console.log(
  `Built ${chapters.length} chapters, ${sections.length} searchable sections, ${quiz.length} quiz questions (${policies.length} policies) -> public/`
);
