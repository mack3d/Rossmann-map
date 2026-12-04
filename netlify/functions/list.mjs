// Wspólne listy zadań. Każdy, kto zna link (ID listy), może ją czytać i edytować.
//   GET  /api/list?id=ID&rev=N   -> { unchanged: true, rev } albo pełny stan listy
//   POST /api/list {action:"create", entries:[{n,city,task}], done:[n]}  -> nowa lista (zwraca stan z "id")
//   POST /api/list {action:"ops", id, ops:[...]}                          -> zastosuj zmiany, zwróć stan
//
// Zmiany są przesyłane jako operacje (dodaj, usuń, oznacz...), a serwer stosuje je na aktualnym stanie,
// więc edycje różnych osób się nie nadpisują. Zapis jest warunkowy (ETag) z ponawianiem przy równoczesnej edycji.
// Dane: Netlify Blobs, magazyn "lists", klucz "l-<ID>". Adres /api/list to przekierowanie z netlify.toml.
import { getStore } from "@netlify/blobs";

const TTL = 5 * 24 * 60 * 60 * 1000; // numery i oznaczenia wygasają po 5 dniach (jak w aplikacji)
const MAX_ITEMS = 2000, MAX_OPS = 300, MAX_TASK = 500, MAX_CITY = 80;
const ID_RE = /^[a-f0-9]{32}$/;
const keyOf = (id) => `l-${id}`;
const lists = () => getStore({ name: "lists", consistency: "strong" });

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const emptyDoc = (id) => {
  const now = Date.now();
  return { id, rev: 0, createdAt: now, updatedAt: now, list: [], added: {}, tasks: {}, done: {} };
};

// Usuwa wygasłe wpisy (to samo robi aplikacja u siebie)
function prune(d, now) {
  d.list = d.list.filter((n) => {
    if (d.added[n] == null) d.added[n] = now;
    return now - d.added[n] < TTL;
  });
  for (const k of Object.keys(d.added)) if (!d.list.includes(Number(k))) delete d.added[k];
  for (const k of Object.keys(d.tasks)) if (!d.list.includes(Number(k))) delete d.tasks[k];
  for (const k of Object.keys(d.done)) if (now - d.done[k] >= TTL) delete d.done[k];
}

const okNum = (n) => Number.isInteger(n) && n >= 1 && n <= 99999;
const str = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

function applyOps(d, ops, now) {
  for (const op of ops) {
    switch (op?.t) {
      case "add": {
        for (const e of Array.isArray(op.entries) ? op.entries : []) {
          const n = Number(e?.n);
          if (!okNum(n)) continue;
          const city = str(e.city, MAX_CITY), task = str(e.task, MAX_TASK);
          const isNew = !d.list.includes(n);
          if (isNew) {
            if (d.list.length >= MAX_ITEMS) continue;
            d.list.push(n);
            d.added[n] = now;
          }
          if (task || (isNew && city)) d.tasks[n] = { task, city };
        }
        break;
      }
      case "rm": {
        const n = Number(op.n);
        d.list = d.list.filter((x) => x !== n);
        delete d.added[n];
        delete d.tasks[n];
        break;
      }
      case "done": {
        const n = Number(op.n);
        if (!okNum(n)) break;
        if (op.v) d.done[n] = now; else delete d.done[n];
        break;
      }
      case "undoAll":
        d.done = {};
        break;
      case "clearList":
        d.list = []; d.added = {}; d.tasks = {};
        break;
    }
  }
}

export default async (req) => {
  try {
    const s = lists();

    if (req.method === "GET") {
      const q = new URL(req.url).searchParams;
      const id = q.get("id") || "";
      if (!ID_RE.test(id)) return json({ error: "bad_id" }, 400);
      const doc = await s.get(keyOf(id), { type: "json" });
      if (!doc) return json({ error: "not_found" }, 404);
      prune(doc, Date.now());
      if (Number(q.get("rev")) === doc.rev) return json({ unchanged: true, rev: doc.rev });
      return json(doc);
    }

    if (req.method !== "POST") return json({ error: "method" }, 405);
    let body;
    try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }

    if (body.action === "create") {
      const doc = emptyDoc(newId());
      const ops = [];
      if (Array.isArray(body.entries)) ops.push({ t: "add", entries: body.entries.slice(0, MAX_ITEMS) });
      if (Array.isArray(body.done)) for (const n of body.done.slice(0, MAX_ITEMS)) ops.push({ t: "done", n, v: true });
      applyOps(doc, ops, Date.now());
      doc.rev = 1;
      const r = await s.setJSON(keyOf(doc.id), doc, { onlyIfNew: true });
      if (!r.modified) return json({ error: "server" }, 500);
      return json(doc);
    }

    if (body.action === "ops") {
      const id = body.id;
      if (typeof id !== "string" || !ID_RE.test(id) || !Array.isArray(body.ops)) return json({ error: "bad_request" }, 400);
      const ops = body.ops.slice(0, MAX_OPS);
      for (let attempt = 0; attempt < 6; attempt++) {
        const cur = await s.getWithMetadata(keyOf(id), { type: "json" });
        if (!cur) return json({ error: "not_found" }, 404);
        const doc = cur.data, now = Date.now();
        prune(doc, now);
        applyOps(doc, ops, now);
        doc.rev = (doc.rev || 0) + 1;
        doc.updatedAt = now;
        const r = await s.setJSON(keyOf(id), doc, { onlyIfMatch: cur.etag });
        if (r.modified) return json(doc);
      }
      return json({ error: "conflict" }, 409);
    }

    return json({ error: "bad_action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
};
