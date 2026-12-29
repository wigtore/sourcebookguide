/* Sourcebook Study — single-page app (no dependencies) */
(() => {
  "use strict";

  // ---------- tiny helpers ----------
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem("sb." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v, quiet) { try { localStorage.setItem("sb." + k, JSON.stringify(v)); } catch {} if (!quiet) touched(k); },
    del(k, quiet) { try { localStorage.removeItem("sb." + k); } catch {} if (!quiet) touched(k); },
  };
  // ---------- cross-device sync ----------
  // Saved items and progress are encrypted with the site key and kept by a Netlify
  // function (netlify/functions/sync.mjs). Every device unlocked with the same password
  // shares one encrypted record; the newest change to each item wins.
  const SYNC_KEYS = ["bm", "spots", "qbm", "missed", "pos", "last", "lastPol"];
  const LAZY_KEYS = ["last", "pos", "lastPol"];      // change often; push less eagerly
  let syncOn = false, syncTimer = null, syncDue = 0, syncBusy = null, syncId = null;
  function touched(k) {
    if (!SYNC_KEYS.includes(k)) return;
    let u; try { u = JSON.parse(localStorage.getItem("sb.__u") || "{}"); } catch { u = {}; }
    u[k] = Date.now(); try { localStorage.setItem("sb.__u", JSON.stringify(u)); } catch {}
    if (syncOn) schedulePush(LAZY_KEYS.includes(k) ? 20000 : 2500);
  }
  const b64 = { from: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)), to: (u) => btoa(String.fromCharCode(...new Uint8Array(u))) };
  const toast = (msg) => { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 1800); };

  let DATA = null;      // decrypted payload
  let ENC = null;       // encrypted file
  let KEY = null;       // AES key (kept in memory for media decryption)
  const view = $("#view");
  const POBR = 3300;    // Gov. Code 3300: guides outside the Sourcebook carry their own label and slug
  const chLab = (n) => DATA.byNum[n]?.label || "Ch. " + n;
  const sbChs = () => DATA.chapters.filter((c) => !c.label);

  // ---------- theme & font size ----------
  const applyTheme = () => { const t = store.get("theme", ""); if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
  const applyFs = () => document.documentElement.style.setProperty("--fs", store.get("fs", 17) + "px");
  applyTheme(); applyFs();
  $("#themeBtn").onclick = () => {
    const dark = document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
    store.set("theme", dark ? "light" : "dark"); applyTheme();
  };

  // ---------- unlock ----------
  async function deriveKey(password, salt, iter) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  }
  async function decryptWith(key) {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64.from(ENC.iv) }, key, b64.from(ENC.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  const PLAIN = !!window.SB_PLAIN;   // hosted without encryption (e.g. claude.ai artifact)
  async function boot() {
    if (PLAIN) {
      try { DATA = await (await fetch("data.json")).json(); }
      catch { view.innerHTML = '<p class="empty">Could not load the study data. Reload the page to try again.</p>'; $("#app").hidden = false; return; }
      $("#lockBtn").hidden = true;
      return start();
    }
    try {
      ENC = await (await fetch("data.enc.json", { cache: "no-cache" })).json();
    } catch {
      document.body.innerHTML = '<p style="padding:24px;font-family:sans-serif">Could not load data.enc.json. Run the build first (see README).</p>';
      return;
    }
    const saved = store.get("key", null);
    if (saved && saved.salt === ENC.salt) {
      try {
        const key = await crypto.subtle.importKey("raw", b64.from(saved.k), "AES-GCM", true, ["encrypt", "decrypt"]);
        DATA = await decryptWith(key); KEY = key;
        return start();
      } catch { store.del("key"); }
    }
    showLogin();
  }
  function showLogin() {
    $("#app").hidden = true; $("#login").hidden = false;
    setTimeout(() => $("#pw").focus(), 50);
  }
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    const btn = $("#loginBtn"); btn.disabled = true; btn.textContent = "Unlocking…"; $("#loginErr").textContent = "";
    try {
      const key = await deriveKey($("#pw").value, b64.from(ENC.salt), ENC.iter);
      DATA = await decryptWith(key); KEY = key;
      if ($("#remember").checked) store.set("key", { salt: ENC.salt, k: b64.to(await crypto.subtle.exportKey("raw", key)) });
      $("#pw").value = "";
      start();
    } catch {
      $("#loginErr").textContent = "Incorrect password.";
    } finally { btn.disabled = false; btn.textContent = "Unlock"; }
  };
  $("#lockBtn").onclick = async () => { if (syncOn && syncDue) await syncNow(); syncOn = false; $("#syncBtn").hidden = true; closePlayer(); Object.values(blobCache).forEach((u) => URL.revokeObjectURL(u)); for (const k in blobCache) delete blobCache[k]; KEY = null; store.del("key"); DATA = null; view.innerHTML = ""; location.hash = ""; showLogin(); };

  async function initSync() {
    if (PLAIN || !KEY) return;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", KEY));
    const h = await crypto.subtle.digest("SHA-256", new Uint8Array([...new TextEncoder().encode("sgt-sync:"), ...raw]));
    syncId = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
    syncOn = true; $("#syncBtn").hidden = false;
    await syncNow();
    if (!initSync._bound) {
      initSync._bound = true;
      document.addEventListener("visibilitychange", () => { if (!syncOn) return; if (document.visibilityState === "visible") syncNow(); else if (syncDue) syncNow(true); });
      setInterval(() => { if (syncOn && document.visibilityState === "visible") syncNow(); }, 60000);
      $("#syncBtn").onclick = () => syncNow().then((ok) => toast(ok ? "Synced" : "Sync unavailable — saved on this device"));
    }
  }
  function schedulePush(ms) {
    const at = Date.now() + ms;
    if (syncDue && syncDue <= at) return;
    syncDue = at; clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(), ms);
    setSyncState("pending");
  }
  function setSyncState(st) {
    const b = $("#syncBtn"); if (!b) return;
    b.dataset.state = st;
    b.title = { ok: "Synced across your devices", pending: "Changes waiting to sync", busy: "Syncing…", off: "Offline — saved on this device; will sync later" }[st] || "";
    b.setAttribute("aria-label", b.title);
  }
  const localSnap = () => { const d = {}; SYNC_KEYS.forEach((k) => (d[k] = store.get(k, null))); let u; try { u = JSON.parse(localStorage.getItem("sb.__u") || "{}"); } catch { u = {}; } return { u, d }; };
  function mergeInto(remote) {
    const loc = localSnap(); let changed = false; const U = { ...loc.u };
    for (const k of SYNC_KEYS) {
      const rv = remote.d[k], lv = loc.d[k], ru = remote.u[k] || 0, lu = loc.u[k] || 0;
      if (rv == null && lv == null) continue;
      let nv = lv;
      if (!lu && lv != null && rv != null && Array.isArray(lv) && Array.isArray(rv)) {   // first sync of older local saves: keep both
        const seen = new Set(rv.map((x) => JSON.stringify(x))); nv = rv.concat(lv.filter((x) => !seen.has(JSON.stringify(x))));
      } else if (!lu && lv && rv && typeof lv === "object" && typeof rv === "object" && !Array.isArray(lv)) { nv = { ...lv, ...rv };
      } else if (ru > lu) nv = rv;             // newest edit wins
      if (JSON.stringify(nv) !== JSON.stringify(lv)) { if (nv == null) store.del(k, true); else store.set(k, nv, true); changed = true; }
      U[k] = Math.max(ru, lu, JSON.stringify(nv) !== JSON.stringify(rv) ? Date.now() : 0);
    }
    try { localStorage.setItem("sb.__u", JSON.stringify(U)); } catch {}
    return changed;
  }
  async function syncNow(beacon) {
    if (!syncOn) return false;
    if (syncBusy) return syncBusy;
    clearTimeout(syncTimer); syncDue = 0; setSyncState("busy");
    syncBusy = (async () => {
      try {
        const url = "/api/sync?id=" + syncId;
        let changed = false;
        if (!beacon) {
          const r = await fetch(url, { cache: "no-store" });
          if (!r.ok) throw new Error("get " + r.status);
          const body = await r.json();
          if (body && body.ct) {
            const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64.from(body.iv) }, KEY, b64.from(body.ct));
            changed = mergeInto(JSON.parse(new TextDecoder().decode(pt)));
          }
        }
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, KEY, new TextEncoder().encode(JSON.stringify(localSnap())));
        const put = await fetch(url, { method: "PUT", keepalive: !!beacon, headers: { "content-type": "application/json" }, body: JSON.stringify({ iv: b64.to(iv), ct: b64.to(ct) }) });
        if (!put.ok) throw new Error("put " + put.status);
        setSyncState("ok");
        if (changed && ["", "#", "#policy", "#saved"].includes(location.hash)) route();
        return true;
      } catch (e) { setSyncState("off"); return false; }
      finally { syncBusy = null; }
    })();
    return syncBusy;
  }

  function start() {
    $("#login").hidden = true; $("#app").hidden = false;
    setTimeout(initSync, 0);
    DATA.byNum = Object.fromEntries(DATA.chapters.map((c) => [c.n, c]));
    DATA.mediaByCh = Object.fromEntries((DATA.media || []).map((m) => [m.ch, m]));
    DATA.sections.forEach((s) => (s.lc = (s.title + " " + s.parent + " " + s.text).toLowerCase()));
    DATA.policies = DATA.policies || []; DATA.pmPdfs = DATA.pmPdfs || [];
    DATA.polByNum = Object.fromEntries(DATA.policies.map((p) => [p.num, p]));
    DATA.pchs = [...new Map(DATA.policies.map((p) => [p.pch, p.pchName])).entries()].sort((a, b) => a[0] - b[0]);
    // every playable episode: Sourcebook chapters, then the POBR and Policy Manual episodes (which can also be watched)
    DATA.episodes = DATA.episodes || [];
    DATA.epById = Object.fromEntries(DATA.episodes.map((e) => [e.id, e]));
    DATA.epByPol = {};
    DATA.episodes.forEach((e) => Object.entries(e.marks || {}).forEach(([n, t]) => (DATA.epByPol[n] = { e, t })));
    DATA.tracks = [
      ...(DATA.media || []).map((m) => ({ key: String(m.ch), group: "sb", label: `Ch. ${m.ch} · ${DATA.byNum[m.ch]?.title || ""}`, href: "#/ch/" + m.ch, album: "Legal Sourcebook", audio: m.audio, duration: m.duration, ep: DATA.epById[String(m.ch)] })),
      ...DATA.episodes.filter((e) => e.group !== "sb").map((e) => ({ key: e.id, group: e.group, label: e.title, href: "#/watch/" + e.id, album: e.group === "pm" ? "IPD Policy Manual" : "Peace Officers' Bill of Rights", audio: e.audio, duration: e.duration, ep: e })),
    ];
    DATA.trackByKey = Object.fromEntries(DATA.tracks.map((t) => [t.key, t]));
    window.addEventListener("hashchange", route);
    route();
  }

  // ---------- search engine ----------
  function parseQuery(q) {
    const terms = [];
    q.toLowerCase().replace(/"([^"]+)"|(\S+)/g, (m, phrase, word) => { const t = (phrase || word).trim(); if (t) terms.push(t); });
    return terms;
  }
  function count(hay, needle) { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; } return n; }
  function search(q, chFilter) {
    const terms = parseQuery(q);
    if (!terms.length) return { terms, results: [] };
    const run = (needAll) => {
      const out = [];
      for (const s of DATA.sections) {
        if (chFilter === "pm" ? !s.pol && !DATA.byNum[s.ch]?.pm : chFilter === "sb" ? !!s.pol || !!DATA.byNum[s.ch]?.label : chFilter && s.ch !== chFilter) continue;
        let score = 0, hits = 0;
        for (const t of terms) {
          const c = count(s.lc, t);
          if (c) { hits++; score += Math.min(c, 8) + (s.title.toLowerCase().includes(t) ? 6 : 0) + (s.parent.toLowerCase().includes(t) ? 2 : 0); }
        }
        if (needAll ? hits === terms.length : hits > 0) out.push({ s, score: score + hits * 4 });
      }
      return out.sort((a, b) => b.score - a.score);
    };
    let results = run(true), partial = false;
    if (!results.length && terms.length > 1) { results = run(false); partial = true; }
    return { terms, results, partial };
  }
  function highlight(text, terms) {
    if (!terms.length) return esc(text);
    const re = new RegExp("(" + terms.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "gi");
    return esc(text).replace(re, "<mark>$1</mark>");
  }
  function snippet(text, terms, len = 190) {
    const lc = text.toLowerCase();
    let pos = -1;
    for (const t of terms) { const p = lc.indexOf(t); if (p !== -1 && (pos === -1 || p < pos)) pos = p; }
    if (pos === -1) return highlight(text.slice(0, len), terms) + (text.length > len ? "…" : "");
    const start = Math.max(0, pos - 60);
    const s = (start ? "…" : "") + text.slice(start, start + len) + (start + len < text.length ? "…" : "");
    return highlight(s, terms);
  }
  // highlight terms inside rendered HTML (text nodes only)
  function markIn(root, terms) {
    $$("mark.hl", root).forEach((m) => m.replaceWith(document.createTextNode(m.textContent)));
    root.normalize();
    if (!terms.length) return [];
    const re = new RegExp(terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest("button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
    const marks = [];
    for (const node of nodes) {
      const txt = node.nodeValue; re.lastIndex = 0;
      if (!re.test(txt)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment(); let last = 0, m;
      while ((m = re.exec(txt))) {
        frag.append(txt.slice(last, m.index));
        const mk = document.createElement("mark"); mk.className = "hl"; mk.textContent = m[0];
        frag.append(mk); marks.push(mk); last = m.index + m[0].length;
      }
      frag.append(txt.slice(last));
      node.replaceWith(frag);
    }
    return marks;
  }

  // ---------- encrypted media ----------
  const blobCache = {};
  const fmtTime = (t) => { t = Math.max(0, Math.floor(t || 0)); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); };
  const fmtMin = (t) => Math.round(t / 60) + " min";
  const mediaPath = (name, type) => (type === "application/pdf" ? "pdf/" : "audio/") + name;
  async function getMedia(name, type) {
    if (PLAIN) return mediaPath(name, type);
    if (blobCache[name]) return blobCache[name];
    const res = await fetch("m/" + name + ".enc");
    if (!res.ok) throw new Error("Missing file " + name);
    const buf = new Uint8Array(await res.arrayBuffer());
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, KEY, buf.slice(12));
    return (blobCache[name] = URL.createObjectURL(new Blob([pt], { type })));
  }
  const pdfName = (m) => m.ch == null ? m.pdf : `Ch${m.ch}_${(DATA.byNum[m.ch]?.title || "Study_Guide").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "")}_Study_Guide.pdf`;
  async function openPdf(m, download) {
    // open the window synchronously (inside the tap) so phones don't block it
    const win = download ? null : window.open("", "_blank");
    if (win) win.document.write('<p style="font-family:sans-serif;padding:20px">Opening study guide…</p>');
    try {
      const url = await getMedia(m.pdf, "application/pdf");
      if (win) { win.location.href = url; return; }
      const a = document.createElement("a"); a.href = url; a.download = pdfName(m); document.body.append(a); a.click(); a.remove();
    } catch (e) { if (win) win.close(); toast("Couldn't open the PDF."); }
  }
  function downloadPdf(m) { return openPdf(m, true); }

  // ---------- audio player ----------
  const audio = $("#audio");
  const SILENT = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
  const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
  let curCh = null, loadingCh = null, seeking = false;
  const positions = () => store.get("pos", {});
  function savePos() {
    if (!curCh || !audio.duration) return;
    const p = positions(); p[curCh] = audio.currentTime >= audio.duration - 5 ? 0 : Math.floor(audio.currentTime); store.set("pos", p);
  }
  function setPlayIcon() { $("#plPlay").textContent = audio.paused ? "▶" : "❚❚"; $("#plPlay").setAttribute("aria-label", audio.paused ? "Play" : "Pause"); refreshRows(); }
  function refreshRows() {
    $$("[data-play]").forEach((b) => {
      const on = b.dataset.play === curCh;
      b.textContent = on && !audio.paused ? "❚❚" : loadingCh === b.dataset.play ? "…" : "▶";
      b.closest(".media-row")?.classList.toggle("playing", on);
    });
  }
  async function playTrack(key, at) {
    key = String(key);
    const tr = DATA.trackByKey[key];
    if (!tr) return;
    if (curCh === key && audio.src && !audio.src.startsWith("data:")) {
      if (at != null) { audio.currentTime = at; audio.play().catch(() => {}); } else audio.paused ? audio.play() : audio.pause();
      return;
    }
    savePos();
    // unlock audio on iOS while still inside the tap
    audio.src = SILENT; audio.play().catch(() => {});
    loadingCh = key; curCh = key; showPlayer(); refreshRows();
    $("#plTitle").textContent = tr.label + " — loading…";
    try {
      const url = await getMedia(tr.audio, "audio/mpeg");
      if (curCh !== key) return;
      audio.src = url;
      audio.playbackRate = store.get("speed", 1);
      const start = at != null ? at : positions()[key] || 0;
      audio.addEventListener("loadedmetadata", () => { if (start) audio.currentTime = start; }, { once: true });
      await audio.play().catch(() => {});
      $("#plTitle").textContent = tr.label;
      $("#plTitle").href = tr.href;
      if ("mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: tr.label, artist: "Sergeant's Study Hour", album: tr.album });
      }
    } catch { toast("Couldn't load the audio."); closePlayer(); }
    finally { loadingCh = null; refreshRows(); watchHook?.(); }
  }
  const playChapter = (ch) => playTrack(ch);
  function showPlayer() { $("#player").hidden = false; document.body.classList.add("has-player"); }
  function closePlayer() { savePos(); audio.pause(); audio.removeAttribute("src"); audio.load(); curCh = null; $("#player").hidden = true; document.body.classList.remove("has-player"); refreshRows(); }
  $("#plPlay").onclick = () => (audio.paused ? audio.play() : audio.pause());
  $("#plBack").onclick = () => (audio.currentTime = Math.max(0, audio.currentTime - 15));
  $("#plFwd").onclick = () => (audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 30));
  $("#plClose").onclick = closePlayer;
  const showSpeed = () => ($("#plSpeed").textContent = store.get("speed", 1) + "×");
  showSpeed();
  $("#plSpeed").onclick = () => { const cur = store.get("speed", 1); const next = SPEEDS[(SPEEDS.indexOf(cur) + 1) % SPEEDS.length]; store.set("speed", next); audio.playbackRate = next; showSpeed(); };
  const seek = $("#plSeek");
  seek.oninput = () => { seeking = true; $("#plCur").textContent = fmtTime((seek.value / 1000) * (audio.duration || 0)); };
  seek.onchange = () => { if (audio.duration) audio.currentTime = (seek.value / 1000) * audio.duration; seeking = false; };
  seek.max = 1000;
  let lastSave = 0;
  audio.ontimeupdate = () => {
    if (audio.src.startsWith("data:")) return;
    watchHook?.();
    if (!seeking && audio.duration) seek.value = Math.round((audio.currentTime / audio.duration) * 1000);
    $("#plCur").textContent = fmtTime(audio.currentTime);
    $("#plDur").textContent = fmtTime(audio.duration);
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); savePos(); }
  };
  audio.onplay = audio.onpause = () => { if (!audio.src.startsWith("data:")) { setPlayIcon(); savePos(); watchHook?.(); } };
  audio.addEventListener("seeked", () => watchHook?.());
  audio.onended = () => {
    // the silent placeholder that unlocks iOS audio also fires "ended"; only a real episode finishing should advance
    if (audio.src.startsWith("data:") || loadingCh || !(audio.duration > 1)) return;
    savePos(); setPlayIcon();
    const cur = DATA.trackByKey[curCh], list = DATA.tracks.filter((t) => cur && t.group === cur.group), i = list.indexOf(cur);
    if (store.get("autoNext", true) && i >= 0 && i + 1 < list.length) {
      const nx = list[i + 1]; toast("Next: " + nx.label);
      playTrack(nx.key, 0);
      if (location.hash === "#watch-" + cur.key) go("#/watch/" + nx.key);
    }
  };
  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("play", () => audio.play());
    navigator.mediaSession.setActionHandler("pause", () => audio.pause());
    navigator.mediaSession.setActionHandler("seekbackward", () => (audio.currentTime = Math.max(0, audio.currentTime - 15)));
    navigator.mediaSession.setActionHandler("seekforward", () => (audio.currentTime += 30));
  }
  window.addEventListener("pagehide", savePos);

  // ---------- audio page ----------
  function renderAudio() {
    window.onscroll = null;
    const pos = positions();
    const total = DATA.tracks.reduce((a, t) => a + t.duration, 0);
    const row = (t) => {
      const p = pos[t.key] || 0;
      return `<div class="media-row">
        <button class="play-btn" data-play="${t.key}" aria-label="Play ${esc(t.label)}">▶</button>
        <div class="info"><a href="${t.href}">${esc(t.ep ? t.ep.short : t.label)}</a>
          <small>${fmtMin(t.duration)}${t.ep && t.group === "pm" ? ` · policies ${esc(t.ep.range)}` : ""}${p ? ` · ${fmtTime(p)} listened` : ""}</small>
          ${p ? `<div class="prog"><i style="width:${Math.min(100, (p / t.duration) * 100)}%"></i></div>` : ""}</div>
        ${t.ep ? `<div class="acts"><button class="btn small" data-watch="${t.key}">Watch</button></div>` : ""}
      </div>`;
    };
    const sect = (g, label, note) => {
      const list = DATA.tracks.filter((t) => t.group === g);
      if (!list.length) return "";
      const mins = list.reduce((a, t) => a + t.duration, 0);
      return `<div class="section-label">${label} · ${list.length === 1 ? fmtMin(mins) : `${list.length} episodes · ${Math.floor(mins / 3600) ? Math.floor(mins / 3600) + " hr " : ""}${Math.round((mins % 3600) / 60)} min`}</div>
        ${note ? `<p class="hint" style="margin:0 0 10px">${note}</p>` : ""}${list.map(row).join("")}`;
    };
    view.innerHTML = `
      <h1 class="page-title">Audio & Watch</h1>
      <p class="page-sub">Sergeant's Study Hour · ${DATA.tracks.length} episodes · ${Math.floor(total / 3600)} hr ${Math.round((total % 3600) / 60)} min. Picks up where you left off, keeps playing when your screen locks, and works with your car's controls.</p>
      <div class="panel" style="padding:12px 14px"><label class="row" style="justify-content:space-between;cursor:pointer">
        <span>Auto-play the next episode</span><input type="checkbox" id="autoNext" ${store.get("autoNext", true) ? "checked" : ""}></label></div>
      ${sect("pobr", "Peace Officers' Bill of Rights", "")}
      ${sect("pm", "IPD Policy Manual", "Every policy's key points, read in manual order. Tap Watch to see the slides.")}
      ${sect("sb", "Legal Sourcebook", DATA.episodes.some((e) => e.group === "sb") ? "A chapter-by-chapter overview of the Sourcebook. Tap Watch to follow along with slides." : "")}`;
    $("#autoNext").onchange = (e) => store.set("autoNext", e.target.checked);
    $$("[data-play]").forEach((b) => (b.onclick = () => playTrack(b.dataset.play)));
    $$("[data-watch]").forEach((b) => (b.onclick = () => { playTrack(b.dataset.watch); go("#/watch/" + b.dataset.watch); }));
    refreshRows();
  }

  // ---------- watch: slides that follow the audio ----------
  let watchHook = null, wakeLock = null;
  function renderWatch(id, params) {
    const e = DATA.epById[id], list = DATA.tracks.filter((t) => t.group === e.group), k = list.findIndex((t) => t.key === id);
    const prev = list[k - 1], next = list[k + 1];
    document.body.classList.add("watching");
    view.innerHTML = `
      <div class="reader-head">
        <a class="crumb" href="#/audio">← Audio & Watch</a>
        <div class="reader-tools">${document.fullscreenEnabled ? `<button class="btn small" id="wFull" aria-label="Full screen">⛶ Full screen</button>` : ""}</div>
      </div>
      <div class="watch" id="watch">
        <div class="stage" id="stage" aria-live="off"></div>
        <div class="wbar"><input type="range" id="wSeek" min="0" max="1000" value="0" aria-label="Seek"><span id="wTime"></span></div>
        <div class="wctl">
          <button class="pl-btn" id="wPrev" aria-label="Previous point"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="currentColor"><path d="M6 5h2v14H6zM20 5v14L9 12z"/></svg></button>
          <button class="pl-btn" id="wBack" aria-label="Back 15 seconds">↺15</button>
          <button class="pl-btn pl-main" id="wPlay" aria-label="Play">▶</button>
          <button class="pl-btn" id="wFwd" aria-label="Forward 30 seconds">30↻</button>
          <button class="pl-btn" id="wNext" aria-label="Next point"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="currentColor"><path d="M16 5h2v14h-2zM4 5v14l11-7z"/></svg></button>
          <button class="pl-btn pl-speed" id="wSpeed" aria-label="Playback speed"></button>
        </div>
      </div>
      <h1 class="page-title">${esc(e.title)}</h1>
      <p class="page-sub">${fmtMin(e.duration)} · Tap a point on the slide to jump to it. When your screen locks it keeps playing as audio.</p>
      ${e.group === "pm" ? `<div class="section-label">Policies in this episode</div>
        <div class="wpols">${e.pols.map((n) => `<button class="chip" data-at="${e.marks[n]}"><b>${n}</b> ${esc(DATA.polByNum[n]?.title || "")}</button>`).join("")}</div>`
        : e.group === "sb" ? `<div class="section-label">Topics in this episode</div>
        <div class="wpols">${Object.entries(e.marks).map(([h, t]) => `<button class="chip" data-at="${t}">${esc(h)}</button>`).join("")}</div>
        <div class="row" style="margin-top:12px"><a class="btn" href="#/ch/${e.id}">Read the Ch. ${e.id} guide</a></div>`
        : `<div class="row"><a class="btn" href="#/ch/${POBR}">Read the POBR guide</a></div>`}
      <div class="pager">
        ${prev ? `<a href="#/watch/${prev.key}"><small>← Previous episode</small>${esc(prev.ep.short)}</a>` : "<span></span>"}
        ${next ? `<a class="next" href="#/watch/${next.key}"><small>Next episode →</small>${esc(next.ep.short)}</a>` : "<span></span>"}
      </div>`;
    const stage = $("#stage"), cues = e.cues;
    const live = () => curCh === id && audio.src && !audio.src.startsWith("data:") && audio.duration;
    let idle = params.has("t") ? +params.get("t") : positions()[id] || 0;
    const now = () => (live() ? audio.currentTime : idle);
    const cueAt = (t) => { let lo = 0, hi = cues.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cues[m][0] <= t + 0.05) lo = m; else hi = m - 1; } return lo; };
    const jump = (t) => { t = Math.max(0, Math.min(t, e.duration - 1)); if (live()) { audio.currentTime = t; if (audio.paused) audio.play().catch(() => {}); } else { idle = t; playTrack(id, t); } paint(); };
    let wb = -1, wc = -2;
    // the slide text is our own study-guide content from the (encrypted) payload
    const drawBlock = (b) => {
      stage.innerHTML = b.kind === "title"
        ? `<div class="st-title"><div class="eyebrow">Sergeant's Study Hour · ${esc(b.top)}</div><h2>${esc(b.h)}</h2><div class="rule"></div><p>${esc(b.sub || "")}</p></div>`
        : `<div class="st-top"><b>Sergeant's Study Hour</b> · ${esc(b.top)}</div>
           <div class="st-head">${b.num ? `<span class="st-num">${esc(b.num)}</span>` : ""}<h2>${esc(b.h)}</h2></div>
           <div class="st-card"><div class="st-win"><ul class="st-items">${b.items.map((it, i) => `<li data-i="${i}">${it}</li>`).join("")}</ul>
           <div class="fade t"></div><div class="fade b"></div></div></div>`;
      $$(".st-items > li", stage).forEach((li) => (li.onclick = () => {
        const i = +li.dataset.i, c = cues.find((x) => x[1] === wb && x[2] === i);
        if (c) jump(c[0]);
      }));
    };
    const layout = (cur) => {
      const win = $(".st-win", stage);
      if (!win) return;
      const ul = $(".st-items", stage), items = [...ul.children], H = win.clientHeight, W = stage.clientWidth;
      items.forEach((li, i) => (li.className = i === cur ? "cur" : i < cur ? "done" : ""));
      const big = Math.max(18, Math.min(34, W / 30)), norm = Math.max(16, Math.min(26, W / 44));
      let fs = big;
      const set = () => ul.style.setProperty("--fs", fs + "px"), el = items[cur], fits = () => !el || el.offsetHeight <= H - 8;
      set();
      while (fs > norm && ul.offsetHeight > H) { fs -= 1; set(); }
      while (fs > 12 && !fits()) { fs -= 1; set(); }
      let y = 0;
      if (ul.offsetHeight > H && el) {
        y = Math.max(0, Math.min(el.offsetTop - H * 0.22, ul.offsetHeight - H));
        if (el.offsetTop + el.offsetHeight - y > H) y = el.offsetTop - 4;
      }
      ul.style.transform = `translateY(${-y}px)`;
      $(".fade.t", stage).style.display = y > 2 ? "block" : "none";
      $(".fade.b", stage).style.display = ul.offsetHeight - y > H + 2 ? "block" : "none";
    };
    const paint = () => {
      if (!document.body.contains(stage)) return;
      const t = now(), [, bi, cur] = cues[cueAt(t)];
      if (bi !== wb) { drawBlock(e.blocks[bi]); wb = bi; wc = -2; }
      if (cur !== wc) { wc = cur; layout(cur); }
      const playing = live() && !audio.paused;
      $("#wPlay").textContent = playing ? "❚❚" : loadingCh === id ? "…" : "▶";
      $("#wPlay").setAttribute("aria-label", playing ? "Pause" : "Play");
      $("#wTime").textContent = fmtTime(t) + " / " + fmtTime(e.duration);
      if (!wSeeking) $("#wSeek").value = Math.round((t / e.duration) * 1000);
      $("#wSpeed").textContent = store.get("speed", 1) + "×";
      if (playing && !wakeLock && "wakeLock" in navigator) navigator.wakeLock.request("screen").then((l) => (wakeLock = l)).catch(() => {});
      if (!playing && wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    };
    let wSeeking = false;
    watchHook = paint;
    new ResizeObserver(() => { wc = -2; paint(); }).observe(stage);
    $("#wPlay").onclick = () => (live() ? (audio.paused ? audio.play() : audio.pause()) : playTrack(id, idle));
    $("#wBack").onclick = () => jump(now() - 15);
    $("#wFwd").onclick = () => jump(now() + 30);
    $("#wPrev").onclick = () => { const i = cueAt(now()); jump(now() - cues[i][0] > 2 || !i ? cues[i][0] : cues[i - 1][0]); };
    $("#wNext").onclick = () => { const i = cueAt(now()); if (i + 1 < cues.length) jump(cues[i + 1][0]); };
    $("#wSpeed").onclick = () => $("#plSpeed").click();
    $("#wSeek").oninput = () => { wSeeking = true; $("#wTime").textContent = fmtTime((($("#wSeek").value / 1000) * e.duration)) + " / " + fmtTime(e.duration); };
    $("#wSeek").onchange = () => { wSeeking = false; jump(($("#wSeek").value / 1000) * e.duration); };
    $$("[data-at]").forEach((c) => (c.onclick = () => { jump(+c.dataset.at); window.scrollTo({ top: 0, behavior: "smooth" }); }));
    if ($("#wFull")) $("#wFull").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $("#watch").requestFullscreen().catch(() => {}));
    paint();
    window.onscroll = null;
  }

  // ---------- PDF page ----------
  function renderGuides() {
    window.onscroll = null;
    view.innerHTML = `
      <h1 class="page-title">PDF Study Guides</h1>
      <p class="page-sub">Printable versions of each study guide.</p>
      ${DATA.pmPdfs.length ? `<div class="section-label">IPD Policy Manual 2026</div>` + DATA.pmPdfs.map((m, i) => `
        <div class="media-row">
          <span class="num">§</span>
          <div class="info"><a href="${m.guide ? "#/ch/" + DATA.chapters.find((c) => c.slug === m.slug).n : "#/policy"}">${esc(m.title)}</a><small>${m.pages} pages · ${m.guide ? "every chapter, one page" : DATA.policies.length + " policies"}</small></div>
          <div class="acts">
            ${PLAIN ? `<a class="btn small" href="${mediaPath(m.pdf, "application/pdf")}" target="_blank" rel="noopener">Open PDF</a>` : `
            <button class="btn small" data-popen="${i}">Open</button>
            <button class="btn small" data-pdl="${i}" aria-label="Download">⇩</button>`}
          </div>
        </div>`).join("") + "" : ""}
      ${DATA.byNum[POBR] ? `<div class="section-label">Officer rights</div>
        <div class="media-row">
          <span class="num wide">POBR</span>
          <div class="info"><a href="#/ch/${POBR}">${esc(DATA.byNum[POBR].title)}</a><small>${DATA.byNum[POBR].pages} pages</small></div>
          <div class="acts">
            ${PLAIN ? `<a class="btn small" href="${mediaPath(DATA.byNum[POBR].pdf, "application/pdf")}" target="_blank" rel="noopener">Open PDF</a>` : `
            <button class="btn small" id="gOpen">Open</button>
            <button class="btn small" id="gDl" aria-label="Download POBR PDF">⇩</button>`}
          </div>
        </div>` : ""}
      <div class="section-label">Legal Sourcebook</div>
      ${DATA.media.map((m) => `
        <div class="media-row">
          <span class="num">${m.ch}</span>
          <div class="info"><a href="#/ch/${m.ch}">${esc(DATA.byNum[m.ch]?.title || "")}</a><small>${m.pages} page${m.pages === 1 ? "" : "s"}</small></div>
          <div class="acts">
            ${PLAIN ? `<a class="btn small" href="${mediaPath(m.pdf, "application/pdf")}" target="_blank" rel="noopener">Open PDF</a>` : `
            <button class="btn small" data-open="${m.ch}">Open</button>
            <button class="btn small" data-dl="${m.ch}" aria-label="Download chapter ${m.ch} PDF">⇩</button>`}
          </div>
        </div>`).join("")}`;
    $$("[data-open]").forEach((b) => (b.onclick = () => openPdf(DATA.mediaByCh[+b.dataset.open])));
    $$("[data-dl]").forEach((b) => (b.onclick = () => downloadPdf(DATA.mediaByCh[+b.dataset.dl])));
    if ($("#gOpen")) { $("#gOpen").onclick = () => openPdf(DATA.byNum[POBR]); $("#gDl").onclick = () => downloadPdf(DATA.byNum[POBR]); }
    $$("[data-popen]").forEach((b) => (b.onclick = () => openPdf(DATA.pmPdfs[+b.dataset.popen])));
    $$("[data-pdl]").forEach((b) => (b.onclick = () => downloadPdf(DATA.pmPdfs[+b.dataset.pdl])));
  }

  // ---------- routing ----------
  // Views use plain hash names (#ch-3, #search, #audio, #pdfs, #quiz, #saved) so links work
  // everywhere; extra state (search terms, section to jump to) is passed in memory.
  let pending = new URLSearchParams();
  let lastQ = "", lastQCh = 0;
  const toName = (path) => {
    const p = path.split("/").filter(Boolean);
    if (p[0] === "ch") return DATA.byNum[p[1]]?.slug || "ch-" + p[1];
    if (p[0] === "p") return "p-" + p[1];
    if (p[0] === "guides") return "pdfs";
    if (p[0] === "watch") return "watch-" + p[1];
    return p[0] || "";
  };
  function go(h) {
    const [path, qs] = h.replace(/^#/, "").split("?");
    pending = new URLSearchParams(qs || "");
    const name = toName(path);
    if (location.hash.replace(/^#/, "") === name) route(); else location.hash = name;
  }
  document.addEventListener("click", (e) => {
    const a = e.target.closest('a[href^="#/"]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault(); go(a.getAttribute("href"));
  });
  function parseHash() {
    const name = location.hash.replace(/^#/, "");
    if (name.startsWith("/")) { const [path, qs] = name.split("?"); return { parts: path.split("/").filter(Boolean), params: new URLSearchParams(qs || "") }; }
    const m = name.match(/^ch-(\d+)$/), pm = name.match(/^p-(\d+)$/), wm = name.match(/^watch-([a-z0-9]+)$/);
    const own = DATA.chapters.find((c) => c.slug && c.slug === name);
    const parts = own ? ["ch", String(own.n)] : m ? ["ch", m[1]] : pm ? ["p", pm[1]] : wm ? ["watch", wm[1]] : name === "pdfs" ? ["guides"] : name ? [name] : [];
    const params = pending; pending = new URLSearchParams();
    return { parts, params };
  }
  function setTab(tab) { $$("[data-tab]").forEach((a) => a.classList.toggle("active", a.dataset.tab === tab)); }
  function route() {
    if (!DATA) return;
    const { parts, params } = parseHash();
    setReading(null);
    watchHook = null; document.body.classList.remove("watching");
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    window.scrollTo(0, 0);
    const [a, b] = parts;
    if (a === "ch" && DATA.byNum[b]) { setTab(DATA.byNum[b].pm ? "policy" : "home"); renderChapter(+b, params); }
    else if (a === "p" && DATA.polByNum[b]) { setTab("policy"); renderPolicy(b, params); }
    else if (a === "policy") { setTab("policy"); renderPolicyList(); }
    else if (a === "search") { setTab("search"); renderSearch(params.has("q") ? params.get("q") : lastQ, params.has("q") ? (params.get("ch") === "pm" ? "pm" : +params.get("ch") || 0) : lastQCh); }
    else if (a === "quiz") { setTab("quiz"); renderQuizSetup(); }
    else if (a === "audio") { setTab("audio"); renderAudio(); }
    else if (a === "watch" && DATA.epById[b]) { setTab("audio"); renderWatch(b, params); }
    else if (a === "guides") { setTab("guides"); renderGuides(); }
    else if (a === "saved") { setTab("saved"); renderSaved(); }
    else { setTab("home"); renderHome(); }
    $("#topQ").value = a === "search" ? (params.has("q") ? params.get("q") : lastQ) : "";
  }
  $("#topSearch").onsubmit = (e) => { e.preventDefault(); go("#/search?q=" + encodeURIComponent($("#topQ").value.trim())); };

  // ---------- home ----------
  function renderHome() {
    const last = store.get("last", null);
    const lastCh = last && DATA.byNum[last.ch];
    const examples = ["knock notice", "\"probable cause\"", "curtilage", "Miranda juvenile", "EPO", "23152", "dog sniff", "inventory"];
    view.innerHTML = `
      <h1 class="page-title">Sergeant's Exam Study</h1>
      <p class="page-sub">Legal Sourcebook: ${sbChs().length} chapters${DATA.byNum[POBR] ? " · Peace Officers' Bill of Rights" : ""}${DATA.policies.length ? ` · IPD Policy Manual: ${DATA.policies.length} policies` : ""} · ${DATA.quiz.length} quiz questions</p>
      <form class="searchbox" id="homeSearch"><input type="search" id="homeQ" placeholder="Search keywords, codes, cases…" aria-label="Search" autocomplete="off"></form>
      <div class="chips">${examples.map((x) => `<button class="chip" data-q="${esc(x)}">${esc(x.replace(/"/g, ""))}</button>`).join("")}</div>
      <div class="home-links">
        ${DATA.policies.length ? `<a href="#/policy"><span>§</span>Policy<small>${DATA.policies.length} policies</small></a>` : ""}
        <a href="#/audio"><span>♫</span>Audio<small>${DATA.tracks.length} episodes</small></a>
        <a href="#/guides"><span>⎙</span>PDFs<small>printable</small></a>
        <a href="#/saved"><span>★</span>Saved<small>${savedCount()} item${savedCount() === 1 ? "" : "s"}</small></a>
      </div>
      ${lastCh ? `<a class="resume" href="#/ch/${last.ch}?s=${encodeURIComponent(last.id || "")}"><span><small>Continue reading</small>${chLab(last.ch)} · ${esc(lastCh.title)}</span><span>→</span></a>` : ""}
      ${DATA.byNum[POBR] ? `<div class="section-label">Officer rights</div>
      <div class="grid"><a class="card" href="#/ch/${POBR}"><span class="num wide">POBR</span>
        <span><h3>${esc(DATA.byNum[POBR].title)}</h3><p>Gov. Code 3300–3313 · ${DATA.quiz.filter((q) => q.ch === POBR).length} quiz questions</p></span></a></div>` : ""}
      <div class="section-label">Legal Sourcebook chapters</div>
      <div class="grid">${sbChs().map((c) => `
        <a class="card" href="#/ch/${c.n}"><span class="num">${c.n}</span>
          <span><h3>${esc(c.title)}</h3><p>${c.toc.filter((t) => t.level === 2).length} sections</p></span></a>`).join("")}
      </div>`;
    $("#homeSearch").onsubmit = (e) => { e.preventDefault(); const q = $("#homeQ").value.trim(); if (q) go("#/search?q=" + encodeURIComponent(q)); };
    $$(".chip[data-q]").forEach((b) => (b.onclick = () => go("#/search?q=" + encodeURIComponent(b.dataset.q))));
  }

  // ---------- search page ----------
  function renderSearch(q, ch) {
    lastQ = q; lastQCh = ch;
    view.innerHTML = `
      <h1 class="page-title">Search</h1>
      <form class="searchbox" id="sForm"><input type="search" id="sQ" value="${esc(q)}" placeholder="Search keywords, codes, cases…" aria-label="Search" autocomplete="off"></form>
      <p class="hint">Tip: use quotes for exact phrases, e.g. "reasonable suspicion". All words must match.</p>
      <div class="chips" id="chFilter">
        <button class="chip ${!ch ? "on" : ""}" data-ch="0">All</button>
        ${DATA.policies.length ? `<button class="chip ${ch === "pm" ? "on" : ""}" data-ch="pm">Policy Manual</button><button class="chip ${ch === "sb" ? "on" : ""}" data-ch="sb">Sourcebook</button>` : ""}
        ${DATA.byNum[POBR] ? `<button class="chip ${ch === POBR ? "on" : ""}" data-ch="${POBR}">POBR</button>` : ""}
        ${sbChs().map((c) => `<button class="chip ${ch === c.n ? "on" : ""}" data-ch="${c.n}" title="${esc(c.title)}">Ch ${c.n}</button>`).join("")}
      </div>
      <div id="results"></div>`;
    const input = $("#sQ");
    let curCh = ch;
    const draw = () => {
      const val = input.value.trim();
      const box = $("#results");
      if (!val) { box.innerHTML = `<div class="empty">Type a keyword, statute number, or phrase.</div>`; return; }
      const { terms, results, partial } = search(val, curCh);
      if (!results.length) { box.innerHTML = `<div class="empty">No matches for “${esc(val)}”.</div>`; return; }
      const enc = encodeURIComponent(terms.join(" "));
      box.innerHTML = `<p class="hint">${results.length} section${results.length === 1 ? "" : "s"}${partial ? " (partial matches — not every word found)" : ""}</p>` +
        results.slice(0, 80).map(({ s }) => `
          <a class="result" href="${s.pol ? `#/p/${s.pol}?q=${enc}` : `#/ch/${s.ch}?s=${s.id}&q=${enc}`}">
            <div class="where">${s.pol ? `<span class="srcbadge">Policy</span> ${esc(s.parent)}` : `${chLab(s.ch)} · ${esc(DATA.byNum[s.ch].title)}${s.parent ? " › " + esc(s.parent) : ""}`}</div>
            <h4>${highlight(s.title, terms)}</h4>
            <p>${snippet(s.text, terms)}</p>
          </a>`).join("");
    };
    let t;
    input.oninput = () => { clearTimeout(t); t = setTimeout(() => { lastQ = input.value.trim(); lastQCh = curCh; draw(); }, 160); };
    $("#sForm").onsubmit = (e) => { e.preventDefault(); input.blur(); };
    $$("#chFilter .chip").forEach((b) => (b.onclick = () => {
      curCh = isNaN(+b.dataset.ch) ? b.dataset.ch : +b.dataset.ch; $$("#chFilter .chip").forEach((x) => x.classList.toggle("on", x === b));
      lastQ = input.value.trim(); lastQCh = curCh; draw();
    }));
    draw();
    if (!q) input.focus();
  }

  // ---------- bookmarks: exact reading spots ("spots") and quiz questions ("qbm") ----------
  // spot = { t: id/time, ch | pol, tab, i: block index, snip: text used to find it again, title: nearest heading }
  const spots = () => store.get("spots", []);
  const qbm = () => store.get("qbm", []);
  const savedCount = () => store.get("bm", []).length + spots().length + qbm().length;
  let reading = null;   // { ch } or { pol, tab } while a guide is open
  const BLOCKS = "h2, h3, h4, p, li, tr, summary, .key, .ex, .tip";
  const blocks = () => $$(BLOCKS, $("#content") || document.createElement("i")).filter((el) => !el.querySelector(BLOCKS) && !el.closest("details p"));
  const blockText = (el) => {
    const c = el.cloneNode(true);
    $$(".bm", c).forEach((b) => b.remove());
    $$("b.t", c).forEach((b) => b.append(": "));
    $$("td + td, th + th", c).forEach((b) => b.prepend(" · "));
    return c.textContent.replace(/\s+/g, " ").trim().slice(0, 160);
  };
  const readTop = () => $(".topbar").getBoundingClientRect().bottom + (!$("#findbar")?.hidden && $("#findbar") ? $("#findbar").offsetHeight + 8 : 0);
  const here = (s) => reading && (reading.pol ? s.pol === reading.pol && s.tab === reading.tab : s.ch === reading.ch);
  function findBlock(s, list = blocks()) {
    if (list[s.i] && blockText(list[s.i]) === s.snip) return list[s.i];
    return list.find((el) => blockText(el) === s.snip) || null;
  }
  function currentBlock() {
    const list = blocks(), top = readTop() + 4;
    const i = list.findIndex((el) => el.getBoundingClientRect().top >= top - 1);
    return i < 0 ? { el: list[list.length - 1], i: list.length - 1 } : { el: list[i], i };
  }
  function paintSpots() {
    const btn = $("#spotBtn");
    btn.hidden = !reading;
    if (!reading) return;
    const list = blocks();
    $$(".spot", $("#content")).forEach((el) => el.classList.remove("spot"));
    spots().filter(here).forEach((s) => findBlock(s, list)?.classList.add("spot"));
    updateSpotBtn();
  }
  function updateSpotBtn() {
    if (!reading) return;
    const on = !!currentBlock().el?.classList.contains("spot"), btn = $("#spotBtn");
    btn.classList.toggle("on", on); btn.setAttribute("aria-pressed", on);
    btn.setAttribute("aria-label", on ? "Remove bookmark here" : "Bookmark this spot"); btn.title = btn.getAttribute("aria-label");
  }
  function setReading(r) { reading = r; paintSpots(); }
  function flashEl(el) { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
  function goToSpot(id) {
    const s = spots().find((x) => x.t === id), el = s && findBlock(s);
    if (!el) { if (s) toast("That passage has changed. Opened the guide instead."); return; }
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - readTop() - 10);
    flashEl(el); updateSpotBtn();
  }
  $("#spotBtn").onclick = () => {
    const { el, i } = currentBlock();
    if (!el) return;
    if (el.classList.contains("spot")) {
      const gone = spots().filter(here).filter((s) => findBlock(s) === el).map((s) => s.t);
      store.set("spots", spots().filter((s) => !gone.includes(s.t))); toast("Bookmark removed");
    } else {
      const heads = blocks().slice(0, i + 1).filter((b) => /^H[234]$/.test(b.tagName));
      const s = { t: Date.now(), ...reading, i, snip: blockText(el), title: heads.length ? blockText(heads[heads.length - 1]) : "" };
      store.set("spots", [s, ...spots()]);
      const ok = spots().some((x) => x.t === s.t);
      toast(ok ? "Bookmarked. Find it under Saved" : "This browser is blocking saved data"); if (ok) flashEl(el);
    }
    paintSpots();
  };
  let spotTick = 0;
  window.addEventListener("scroll", () => { if (reading && !spotTick) spotTick = setTimeout(() => { spotTick = 0; updateSpotBtn(); }, 120); }, { passive: true });

  // ---------- chapter reader ----------
  function renderChapter(n, params) {
    const c = DATA.byNum[n];
    const idx = DATA.chapters.indexOf(c);
    const prev = DATA.chapters[idx - 1], next = DATA.chapters[idx + 1];
    const bms = store.get("bm", []);
    view.innerHTML = `
      <div class="reader-head">
        <a class="crumb" href="${c.pm ? "#/policy" : "#/"}">${c.pm ? "← Policy Manual" : "← All chapters"}</a>
        <div class="reader-tools">
          <button class="btn small" id="fsDown" aria-label="Smaller text">A−</button>
          <button class="btn small" id="fsUp" aria-label="Larger text">A+</button>
          <button class="btn small" id="findBtn">Find</button>
        </div>
      </div>
      ${c.pm ? `<h1 class="page-title">IPD Policy Manual</h1>${policyTabs("hl")}` : `<h1 class="page-title">${chLab(n)} · ${esc(c.title)}</h1>`}
      ${DATA.mediaByCh[n] ? `<div class="chapter-media">
        <button class="btn accent" id="chListen">▶ Listen · ${fmtMin(DATA.mediaByCh[n].duration)}</button>
        ${DATA.epById[String(n)] ? `<button class="btn accent" id="chWatch">▣ Watch</button>` : ""}
        ${PLAIN ? `<a class="btn accent" href="${mediaPath(DATA.mediaByCh[n].pdf, "application/pdf")}" target="_blank" rel="noopener">⎙ PDF · ${DATA.mediaByCh[n].pages} pg</a>` : `<button class="btn accent" id="chPdf">⎙ PDF · ${DATA.mediaByCh[n].pages} pg</button>`}
      </div>` : ""}
      ${c.slug && DATA.epById[c.slug] ? `<div class="chapter-media">
        <button class="btn accent" id="gListen">▶ Listen · ${fmtMin(DATA.epById[c.slug].duration)}</button>
        <button class="btn accent" id="gWatch">▣ Watch</button>
      </div>` : ""}
      ${c.pdf ? `<div class="chapter-media">
        ${DATA.quiz.some((x) => x.ch === n) ? `<button class="btn accent" id="chQuiz">✓ Quiz · ${DATA.quiz.filter((x) => x.ch === n).length} questions</button>` : `<a class="btn accent" href="#/quiz">✓ Policy quiz</a>`}
        ${PLAIN ? `<a class="btn accent" href="${mediaPath(c.pdf, "application/pdf")}" target="_blank" rel="noopener">⎙ PDF · ${c.pages} pg</a>` : `<button class="btn accent" id="guidePdf">⎙ PDF · ${c.pages} pg</button>`}
      </div>` : ""}
      <div class="legend" ${c.pm ? "hidden" : ""}><span class="lg-ok">Green = upheld / proper</span><span class="lg-bad">Red = unlawful / mistake</span><span class="lg-ex">Yellow = illustration</span></div>
      <div class="findbar" id="findbar" hidden>
        <input type="search" id="findQ" placeholder="Find in this chapter…" aria-label="Find in this chapter">
        <span class="count" id="findCount"></span>
        <button class="btn small" id="findPrev" aria-label="Previous match">↑</button>
        <button class="btn small" id="findNext" aria-label="Next match">↓</button>
        <button class="btn small" id="findClose" aria-label="Close">✕</button>
      </div>
      <details class="toc"><summary>Contents</summary><ol>
        ${c.toc.map((t) => `<li class="l${t.level}"><a href="#/ch/${n}?s=${t.id}" data-id="${t.id}">${esc(t.text)}</a></li>`).join("")}
      </ol></details>
      <article class="content" id="content">${c.html}</article>
      <div class="pager" ${c.pm || (next && next.pm) && !prev ? "hidden" : ""}>
        ${prev && !c.pm ? `<a href="#/ch/${prev.n}"><small>← Previous</small>${chLab(prev.n)} · ${esc(prev.title)}</a>` : "<span></span>"}
        ${next && !next.pm && !c.pm ? `<a class="next" href="#/ch/${next.n}"><small>Next →</small>${chLab(next.n)} · ${esc(next.title)}</a>` : "<span></span>"}
      </div>
      <button class="totop" id="totop" aria-label="Back to top">↑</button>`;

    if (DATA.mediaByCh[n]) {
      $("#chListen").onclick = () => playChapter(n);
      if ($("#chWatch")) $("#chWatch").onclick = () => { playTrack(String(n)); go("#/watch/" + n); };
      if (!PLAIN) $("#chPdf").onclick = () => openPdf(DATA.mediaByCh[n]);
    }
    if ($("#guidePdf")) $("#guidePdf").onclick = () => openPdf(c);
    if ($("#gListen")) { $("#gListen").onclick = () => playTrack(c.slug); $("#gWatch").onclick = () => { playTrack(c.slug); go("#/watch/" + c.slug); }; }
    if ($("#chQuiz")) $("#chQuiz").onclick = () => { store.set("quizSrc", "pobr"); go("#/quiz"); };
    const content = $("#content");
    // bookmark buttons on headings
    $$("h2[id], h3[id]", content).forEach((h) => {
      const b = document.createElement("button");
      b.className = "bm" + (bms.some((x) => x.id === h.id) ? " on" : "");
      b.type = "button"; b.title = "Save this section"; b.setAttribute("aria-label", "Save this section");
      b.textContent = "★";
      b.onclick = () => {
        let list = store.get("bm", []);
        if (list.some((x) => x.id === h.id)) { list = list.filter((x) => x.id !== h.id); b.classList.remove("on"); toast("Removed from Saved"); }
        else { list.unshift({ ch: n, id: h.id, title: h.textContent.replace("★", "").trim() }); b.classList.add("on"); toast("Saved"); }
        store.set("bm", list);
      };
      h.append(b);
    });
    // TOC links scroll without re-render
    $$(".toc a").forEach((a) => (a.onclick = (e) => { e.preventDefault(); $(".toc").open = false; goTo(a.dataset.id); }));

    // find in chapter
    let marks = [], mi = -1;
    const fb = $("#findbar"), fq = $("#findQ");
    const updateFind = () => {
      marks = markIn(content, parseQuery(fq.value)); mi = -1;
      $("#findCount").textContent = fq.value.trim() ? `${marks.length} match${marks.length === 1 ? "" : "es"}` : "";
      if (marks.length) step(1);
    };
    const step = (d) => {
      if (!marks.length) return;
      marks[mi]?.style.removeProperty("outline");
      mi = (mi + d + marks.length) % marks.length;
      marks[mi].style.outline = "2px solid var(--accent)";
      marks[mi].scrollIntoView({ block: "center" });
      $("#findCount").textContent = `${mi + 1} / ${marks.length}`;
    };
    let ft;
    fq.oninput = () => { clearTimeout(ft); ft = setTimeout(updateFind, 200); };
    fq.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } if (e.key === "Escape") $("#findClose").click(); };
    $("#findBtn").onclick = () => { fb.hidden = false; fq.focus(); };
    $("#findNext").onclick = () => step(1);
    $("#findPrev").onclick = () => step(-1);
    $("#findClose").onclick = () => { fb.hidden = true; fq.value = ""; markIn(content, []); $("#findCount").textContent = ""; };

    $("#fsUp").onclick = () => { store.set("fs", Math.min(24, store.get("fs", 17) + 1)); applyFs(); };
    $("#fsDown").onclick = () => { store.set("fs", Math.max(13, store.get("fs", 17) - 1)); applyFs(); };
    $("#totop").onclick = () => window.scrollTo({ top: 0, behavior: "smooth" });

    // highlight search terms and jump to section
    const q = params.get("q");
    if (q) { fb.hidden = false; fq.value = q; marks = markIn(content, parseQuery(q)); $("#findCount").textContent = `${marks.length} match${marks.length === 1 ? "" : "es"}`; }
    setReading({ ch: n });
    const s = params.get("s"), spot = +params.get("spot");
    if (spot) requestAnimationFrame(() => goToSpot(spot));
    else if (s) requestAnimationFrame(() => goTo(s, true));
    store.set("last", { ch: n, id: s || "" });

    // remember the section in view
    const heads = $$("h2[id], h3[id]", content);
    let st;
    window.onscroll = () => {
      clearTimeout(st);
      st = setTimeout(() => {
        if (location.hash !== "#" + toName("/ch/" + n)) return;
        let cur = "";
        for (const h of heads) { if (h.getBoundingClientRect().top < 120) cur = h.id; else break; }
        store.set("last", { ch: n, id: cur });
      }, 250);
    };
  }
  function goTo(id, flash) {
    const el = document.getElementById(id);
    if (!el) return;
    const top = $(".topbar").offsetHeight + (!$("#findbar")?.hidden ? $("#findbar").offsetHeight + 8 : 0) + 10;
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - top);
    if (flash) { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
  }

  // ---------- policy manual ----------
  const pmGuide = () => DATA.chapters.find((c) => c.pm);
  const policyTabs = (on) => pmGuide() ? `<div class="tabs ptabs" role="tablist">
      <a role="tab" class="tab ${on === "list" ? "on" : ""}" href="#/policy">All policies · ${DATA.policies.length}</a>
      <a role="tab" class="tab ${on === "hl" ? "on" : ""}" href="#/ch/${pmGuide().n}">Highlights</a></div>` : "";
  function renderPolicyList() {
    window.onscroll = null;
    const bms = store.get("bm", []);
    const lastP = store.get("lastPol", null);
    view.innerHTML = `
      <h1 class="page-title">IPD Policy Manual</h1>
      ${policyTabs("list")}
      <p class="page-sub">${DATA.policies.length} highlighted policies (2026 manual) · ${DATA.quiz.filter((q) => q.pol).length} quiz questions. Each policy has a Key Points and a Detailed tab.</p>
      <form class="searchbox" id="pSearch"><input type="search" id="pFilter" placeholder="Filter by number or title…" aria-label="Filter policies" autocomplete="off"></form>
      <div class="row" style="margin-bottom:12px">
        ${lastP && DATA.polByNum[lastP] ? `<a class="btn small" href="#/p/${lastP}">Continue: ${lastP}</a>` : ""}
        <a class="btn small" href="#/search?q=&ch=pm">Search policies</a>
        <button class="btn small" id="pQuiz">Quiz on policies</button>
      </div>
      <div id="plist">${DATA.pchs.map(([n, name]) => `
        <div class="pgroup"><div class="section-label">Ch. ${n} · ${esc(name)}</div>
        ${DATA.policies.filter((p) => p.pch === n).map((p) => `
          <a class="prow" href="#/p/${p.num}" data-f="${esc((p.num + " " + p.title).toLowerCase())}">
            <span class="pnum">${p.num}</span><span class="ptitle">${esc(p.title)}</span>${bms.some((b) => b.pol === p.num) ? '<span class="pstar">★</span>' : ""}</a>`).join("")}
        </div>`).join("")}</div>`;
    const f = $("#pFilter");
    f.oninput = () => {
      const v = f.value.trim().toLowerCase();
      $$(".prow").forEach((r) => (r.hidden = v && !r.dataset.f.includes(v)));
      $$(".pgroup").forEach((g) => (g.hidden = !$$(".prow", g).some((r) => !r.hidden)));
    };
    $("#pSearch").onsubmit = (e) => { e.preventDefault(); f.blur(); };
    $("#pQuiz").onclick = () => { store.set("quizSrc", "pm"); go("#/quiz"); };
  }
  function renderPolicy(num, params) {
    const p = DATA.polByNum[num];
    const i = DATA.policies.indexOf(p), prev = DATA.policies[i - 1], next = DATA.policies[i + 1];
    const qs = DATA.quiz.filter((q) => q.pol === num);
    const q = params.get("q");
    let tab = params.get("t") || store.get("polTab", "key");
    if (q) { // open the tab that contains the search terms
      const terms = parseQuery(q), lc = (h) => h.replace(/<[^>]+>/g, " ").toLowerCase();
      if (!terms.every((t) => lc(p.key).includes(t)) && terms.some((t) => lc(p.detail).includes(t))) tab = "detail";
    }
    const saved = () => store.get("bm", []).some((b) => b.pol === num);
    view.innerHTML = `
      <div class="reader-head">
        <a class="crumb" href="#/policy">← All policies</a>
        <div class="reader-tools">
          <button class="btn small" id="fsDown" aria-label="Smaller text">A−</button>
          <button class="btn small" id="fsUp" aria-label="Larger text">A+</button>
          <button class="btn small bmbtn ${saved() ? "on" : ""}" id="pBm" aria-label="Save this policy">★</button>
        </div>
      </div>
      <div class="where muted">Policy Manual · Ch. ${p.pch} · ${esc(p.pchName)}</div>
      <h1 class="page-title">${p.num} · ${esc(p.title)}</h1>
      ${DATA.epByPol[num] ? `<div class="chapter-media">
        <button class="btn accent" id="pListen">▶ Listen</button>
        <button class="btn accent" id="pWatch">▣ Watch</button>
      </div>` : ""}
      <div class="tabs" role="tablist">
        <button role="tab" class="tab ${tab === "key" ? "on" : ""}" data-t="key">Key Points</button>
        <button role="tab" class="tab ${tab === "detail" ? "on" : ""}" data-t="detail">Detailed</button>
        ${qs.length ? `<button class="tab tab-quiz" id="pQuizBtn">Quiz · ${qs.length}</button>` : ""}
      </div>
      <article class="content policy" id="content"></article>
      <div class="pager">
        ${prev ? `<a href="#/p/${prev.num}"><small>← Previous</small>${prev.num} · ${esc(prev.title)}</a>` : "<span></span>"}
        ${next ? `<a class="next" href="#/p/${next.num}"><small>Next →</small>${next.num} · ${esc(next.title)}</a>` : "<span></span>"}
      </div>
      <button class="totop" id="totop" aria-label="Back to top">↑</button>`;
    const content = $("#content");
    const draw = () => {
      content.innerHTML = tab === "key" ? p.key
        : `<div class="plabel">Key points</div>${p.key}<div class="plabel">Section by section</div>${p.detail}`;
      $$(".tab[data-t]").forEach((b) => b.classList.toggle("on", b.dataset.t === tab));
      setReading({ pol: num, tab });
      if (q) { const marks = markIn(content, parseQuery(q)); if (marks[0]) requestAnimationFrame(() => marks[0].scrollIntoView({ block: "center" })); }
    };
    $$(".tab[data-t]").forEach((b) => (b.onclick = () => { tab = b.dataset.t; store.set("polTab", tab); draw(); }));
    draw();
    if (+params.get("spot")) requestAnimationFrame(() => goToSpot(+params.get("spot")));
    if (DATA.epByPol[num]) {
      const { e, t } = DATA.epByPol[num];
      $("#pListen").onclick = () => { playTrack(e.id, t); toast("Playing from Policy " + num); };
      $("#pWatch").onclick = () => { playTrack(e.id, t); go(`#/watch/${e.id}?t=${t}`); };
    }
    if (qs.length) $("#pQuizBtn").onclick = () => runQuiz(shuffle(qs), () => go("#/p/" + num));
    $("#pBm").onclick = () => {
      let list = store.get("bm", []);
      if (saved()) { list = list.filter((b) => b.pol !== num); toast("Removed from Saved"); }
      else { list.unshift({ pol: num, title: p.title }); toast("Saved"); }
      store.set("bm", list); $("#pBm").classList.toggle("on", saved());
    };
    $("#fsUp").onclick = () => { store.set("fs", Math.min(24, store.get("fs", 17) + 1)); applyFs(); };
    $("#fsDown").onclick = () => { store.set("fs", Math.max(13, store.get("fs", 17) - 1)); applyFs(); };
    $("#totop").onclick = () => window.scrollTo({ top: 0, behavior: "smooth" });
    store.set("lastPol", num);
    window.onscroll = null;
  }

  // ---------- saved ----------
  function renderSaved() {
    window.onscroll = null;
    const list = store.get("bm", []).filter((b) => (b.pol ? DATA.polByNum[b.pol] : DATA.byNum[b.ch]));
    const missed = store.get("missed", []);
    const marksList = spots().filter((s) => (s.pol ? DATA.polByNum[s.pol] : DATA.byNum[s.ch]));
    const qList = qbm().map((t) => DATA.quiz.find((q) => q.q === t)).filter(Boolean);
    view.innerHTML = `
      <h1 class="page-title">Saved</h1>
      <p class="page-sub">While reading, tap the bookmark button to save your exact spot, or ★ to save a whole section or policy. ${syncOn ? "Saved items show up on every device you unlock with your password." : "Saved items stay in this browser on this device."}</p>
      <div class="section-label">Bookmarks</div>
      ${marksList.length ? marksList.map((s) => `
        <div class="saved-row"><a class="result" href="${s.pol ? `#/p/${s.pol}?t=${s.tab}&spot=${s.t}` : `#/ch/${s.ch}?spot=${s.t}`}">
          <div class="where">${s.pol ? `<span class="srcbadge">Policy</span> ${s.pol} · ${esc(DATA.polByNum[s.pol].title)}` : `${chLab(s.ch)} · ${esc(DATA.byNum[s.ch].title)}`} · ${new Date(s.t).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</div>
          ${s.title && s.title !== s.snip ? `<h4>${esc(s.title)}</h4><p>${esc(s.snip)}</p>` : `<h4>${esc(s.snip)}</h4>`}
        </a><button class="icon-x" data-rmspot="${s.t}" aria-label="Remove bookmark: ${esc(s.title || s.snip)}">✕</button></div>`).join("") : `<div class="empty">No bookmarks yet.</div>`}
      ${qList.length ? `<div class="section-label">Bookmarked questions</div>
        <div class="row" style="margin-bottom:10px"><button class="btn" id="quizBm">Quiz me on ${qList.length === 1 ? "this question" : "these " + qList.length}</button></div>
        ${qList.map((q, i) => `<div class="saved-row"><details class="result"><summary>${esc(q.q)}</summary><p><b>${esc(q.a[q.c])}</b></p>${q.why ? `<p>${esc(q.why)}</p>` : ""}</details>
          <button class="icon-x" data-rmq="${i}" aria-label="Remove question: ${esc(q.q)}">✕</button></div>`).join("")}` : ""}
      <div class="section-label">★ Sections and policies</div>
      ${list.length ? list.map((b) => b.pol ? `
        <a class="result" href="#/p/${b.pol}">
          <div class="where"><span class="srcbadge">Policy</span> ${esc(DATA.polByNum[b.pol].pchName)}</div>
          <h4>${b.pol} · ${esc(DATA.polByNum[b.pol].title)}</h4>
        </a>` : `
        <a class="result" href="#/ch/${b.ch}?s=${b.id}">
          <div class="where">${chLab(b.ch)} · ${esc(DATA.byNum[b.ch].title)}</div>
          <h4>${esc(b.title)}</h4>
        </a>`).join("") : `<div class="empty">Nothing saved yet.</div>`}
      <div class="section-label">Quiz</div>
      <div class="panel"><div class="row" style="justify-content:space-between">
        <span>${missed.length} missed question${missed.length === 1 ? "" : "s"} to review</span>
        <a class="btn small" href="#/quiz">Open quiz</a>
      </div></div>`;
    $$("[data-rmspot]").forEach((b) => (b.onclick = () => { store.set("spots", spots().filter((s) => s.t !== +b.dataset.rmspot)); toast("Bookmark removed"); renderSaved(); }));
    $$("[data-rmq]").forEach((b) => (b.onclick = () => { store.set("qbm", qbm().filter((t) => t !== qList[+b.dataset.rmq].q)); toast("Bookmark removed"); renderSaved(); }));
    if ($("#quizBm")) $("#quizBm").onclick = () => runQuiz(shuffle(qList), () => renderSaved(), "Back to Saved");
  }

  // ---------- quiz ----------
  function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function renderQuizSetup() {
    window.onscroll = null;
    const hasPm = DATA.quiz.some((q) => q.pol);
    let src = hasPm ? store.get("quizSrc", "sb") : "sb";
    const sbQ = DATA.quiz.filter((q) => !q.pol && q.ch !== POBR), poQ = DATA.quiz.filter((q) => q.ch === POBR), pmQ = DATA.quiz.filter((q) => q.pol);
    const chs = [...new Set(sbQ.map((q) => q.ch))].sort((a, b) => a - b);
    const sel = new Set(store.get("quizCh", []));
    const psel = new Set(store.get("quizPch", []));
    const missed = store.get("missed", []);
    const chipsFor = () => src === "pm"
      ? `<button class="chip ${psel.size ? "" : "on"}" data-ch="0">All</button>` + DATA.pchs.map(([n, name]) => `<button class="chip ${psel.has(n) ? "on" : ""}" data-ch="${n}" title="${esc(name)}">Ch ${n} · ${esc(name)}</button>`).join("")
      : src === "pobr" ? `<span class="muted">All of the Peace Officers' Bill of Rights (Gov. Code 3300–3313).</span>`
      : src === "both" ? `<span class="muted">Everything, from every source.</span>`
      : `<button class="chip ${sel.size ? "" : "on"}" data-ch="0">All</button>` + chs.map((c) => `<button class="chip ${sel.has(c) ? "on" : ""}" data-ch="${c}" title="${esc(DATA.byNum[c]?.title || "")}">Ch ${c}</button>`).join("");
    view.innerHTML = `
      <h1 class="page-title">Quiz</h1>
      <p class="page-sub">${sbQ.length} Legal Sourcebook questions${hasPm ? ` · ${pmQ.length} Policy Manual questions` : ""}${poQ.length ? ` · ${poQ.length} POBR questions` : ""}.</p>
      ${hasPm ? `<div class="panel"><h3>Source</h3>
        <div class="chips" id="qsrc" style="margin:0">
          ${[["sb", "Legal Sourcebook"], ["pm", "Policy Manual"], ...(poQ.length ? [["pobr", "POBR"]] : []), ["both", "All sources"]].map(([k, l]) => `<button class="chip ${src === k ? "on" : ""}" data-src="${k}">${l}</button>`).join("")}
        </div></div>` : ""}
      <div class="panel"><h3>Chapters</h3>
        <div class="chips" id="qch" style="margin:0">${chipsFor()}</div></div>
      <div class="panel"><h3>Length</h3>
        <div class="chips" id="qlen" style="margin:0">
          ${[10, 20, 50, 0].map((n) => `<button class="chip ${store.get("quizLen", 10) === n ? "on" : ""}" data-n="${n}">${n || "All"}</button>`).join("")}
        </div></div>
      <div class="row">
        <button class="btn primary" id="qStart" style="flex:1">Start quiz</button>
        <button class="btn" id="qMissed" ${missed.length ? "" : "disabled"} style="flex:1">Review missed (${missed.length})</button>
      </div>`;
    const bindCh = () => $$("#qch .chip").forEach((b) => (b.onclick = () => {
      const c = +b.dataset.ch, S = src === "pm" ? psel : sel;
      if (!c) S.clear(); else S.has(c) ? S.delete(c) : S.add(c);
      $$("#qch .chip").forEach((x) => x.classList.toggle("on", +x.dataset.ch ? S.has(+x.dataset.ch) : !S.size));
      store.set(src === "pm" ? "quizPch" : "quizCh", [...S]);
    }));
    bindCh();
    $$("#qsrc .chip").forEach((b) => (b.onclick = () => {
      src = b.dataset.src; store.set("quizSrc", src);
      $$("#qsrc .chip").forEach((x) => x.classList.toggle("on", x === b));
      $("#qch").innerHTML = chipsFor(); bindCh();
    }));
    $$("#qlen .chip").forEach((b) => (b.onclick = () => { store.set("quizLen", +b.dataset.n); $$("#qlen .chip").forEach((x) => x.classList.toggle("on", x === b)); }));
    $("#qStart").onclick = () => {
      let pool = src === "both" ? DATA.quiz : src === "pobr" ? poQ : src === "pm" ? pmQ.filter((q) => !psel.size || psel.has(q.pch)) : sbQ.filter((q) => !sel.size || sel.has(q.ch));
      const n = store.get("quizLen", 10);
      pool = shuffle(pool); if (n) pool = pool.slice(0, n);
      runQuiz(pool);
    };
    $("#qMissed").onclick = () => runQuiz(shuffle(DATA.quiz.filter((q) => missed.includes(q.q))));
  }
  function runQuiz(qs, onDone, doneLabel = "Back to policy") {
    setReading(null);
    let i = 0, right = 0;
    const wrongList = [];
    const show = () => {
      if (i >= qs.length) return finish();
      const q = qs[i];
      const order = shuffle(q.a.map((t, k) => ({ t, k })));
      view.innerHTML = `
        <div class="qprog"><span>Question ${i + 1} of ${qs.length}</span><span>${right} correct</span></div>
        <div class="bar"><i style="width:${(i / qs.length) * 100}%"></i></div>
        <div class="panel">
          ${q.pol ? `<a class="qtag" href="#/p/${q.pol}">Policy ${q.pol} · ${esc(DATA.polByNum[q.pol]?.title || "")}</a>` : `<a class="qtag" href="#/ch/${q.ch}">${chLab(q.ch)} · ${esc(DATA.byNum[q.ch]?.title || "")}</a>`}
          <p class="qtext">${esc(q.q)}</p>
          <div id="opts">${order.map((o) => `<button class="opt" data-k="${o.k}">${esc(o.t)}</button>`).join("")}</div>
          <div id="after"></div>
        </div>
        <div class="row"><button class="btn small" id="endQ">End quiz</button><button class="btn small" id="qMark"></button></div>`;
      const paintQ = () => { const on = qbm().includes(q.q); $("#qMark").textContent = on ? "✓ Question bookmarked" : "Bookmark question"; $("#qMark").setAttribute("aria-pressed", on); $("#qMark").classList.toggle("accent", on); };
      $("#qMark").onclick = () => { const on = qbm().includes(q.q); store.set("qbm", on ? qbm().filter((t) => t !== q.q) : [q.q, ...qbm()]); toast(on ? "Bookmark removed" : "Bookmarked. Find it under Saved"); paintQ(); };
      paintQ();
      $("#endQ").onclick = () => (onDone ? onDone() : renderQuizSetup());
      $$(".opt").forEach((b) => (b.onclick = () => {
        const k = +b.dataset.k, ok = k === q.c;
        $$(".opt").forEach((x) => { x.disabled = true; if (+x.dataset.k === q.c) x.classList.add("right"); });
        let missed = store.get("missed", []);
        if (ok) { right++; missed = missed.filter((m) => m !== q.q); }
        else { b.classList.add("wrong"); wrongList.push(q); if (!missed.includes(q.q)) missed.push(q.q); }
        store.set("missed", missed);
        $("#after").innerHTML = `${q.why ? `<div class="why"><b>${ok ? "Correct." : "Not quite."}</b> ${esc(q.why)}</div>` : `<div class="why"><b>${ok ? "Correct." : "Not quite."}</b></div>`}
          <button class="btn primary" id="nextQ">${i + 1 < qs.length ? "Next question" : "See results"}</button>`;
        $("#nextQ").onclick = () => { i++; show(); window.scrollTo(0, 0); };
        $("#nextQ").focus();
      }));
    };
    const finish = () => {
      const pct = qs.length ? Math.round((right / qs.length) * 100) : 0;
      view.innerHTML = `
        <div class="panel" style="text-align:center">
          <p class="muted" style="margin:0">Your score</p>
          <div class="score">${pct}%</div>
          <p style="margin:0 0 12px">${right} of ${qs.length} correct</p>
          <div class="row"><button class="btn primary" id="again" style="flex:1">${onDone ? doneLabel : "New quiz"}</button></div>
        </div>
        ${wrongList.length ? `<div class="section-label">Review</div>` + wrongList.map((q) => `
          <div class="panel">${q.pol ? `<a class="qtag" href="#/p/${q.pol}">Policy ${q.pol}</a>` : `<a class="qtag" href="#/ch/${q.ch}">${chLab(q.ch)}</a>`}
            <p style="margin:0 0 6px;font-weight:600">${esc(q.q)}</p>
            <p style="margin:0 0 6px;color:var(--ok-ink)">✓ ${esc(q.a[q.c])}</p>
            ${q.why ? `<p class="muted" style="margin:0;font-size:.9rem">${esc(q.why)}</p>` : ""}</div>`).join("") : ""}`;
      $("#again").onclick = () => (onDone ? onDone() : renderQuizSetup());
    };
    show();
  }

  boot();
})();
