// Cross-device sync for bookmarks and quiz progress.
//
// The browser encrypts progress with the site key (derived from STUDY_PASSWORD)
// before sending it, so this function only ever stores ciphertext. The record id
// is a SHA-256 of that key, so only devices that know the password can find it.
import { getStore } from "@netlify/blobs";

const MAX_BYTES = 1_000_000;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default async (req) => {
  const id = new URL(req.url).searchParams.get("id") || "";
  if (!/^[a-f0-9]{64}$/.test(id)) return json({ error: "bad id" }, 400);
  const store = getStore({ name: "study-progress", consistency: "strong" });

  if (req.method === "GET") {
    const rec = await store.get(id, { type: "json" });
    return json(rec);                       // null when nothing saved yet
  }

  if (req.method === "PUT") {
    const text = await req.text();
    if (text.length > MAX_BYTES) return json({ error: "too large" }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
    if (typeof body?.iv !== "string" || typeof body?.ct !== "string") return json({ error: "bad body" }, 400);
    await store.setJSON(id, { iv: body.iv, ct: body.ct, at: Date.now() });
    return json({ ok: true });
  }

  return json({ error: "method not allowed" }, 405);
};

export const config = { path: "/api/sync" };
