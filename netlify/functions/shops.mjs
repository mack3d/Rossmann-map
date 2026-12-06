// Wspólna lista sklepów Rossmann dla wszystkich użytkowników.
//   GET /api/shops  ->  { date, updatedAt, shops: [{n, lat, lng, city, street, zip}, ...] }
//
// Lista jest zapisana w Netlify Blobs (magazyn "rossmann", klucz "shops-latest").
// Pierwsze zapytanie w nowym dniu (czas polski) pobiera wszystkie regiony 1..33 z rossmann.pl
// i nadpisuje zapisaną listę. Pozostałe zapytania tego dnia dostają gotową listę bez kontaktu z Rossmannem.
// Adres /api/shops jest przekierowaniem w netlify.toml na /.netlify/functions/shops
import { getStore } from "@netlify/blobs";

const STORE = "rossmann";
const KEY = "shops-latest";
const KEY_FAIL = "last-failure";
const SCHEMA = 2; // wersja formatu zapisanej listy – po zmianie formatu lista odświeży się od razu, a nie dopiero jutro
const REGIONS = Array.from({ length: 33 }, (_, i) => i + 1);
const CONCURRENCY = 6;          // ile regionów pobieramy naraz
const RETRY_AFTER_FAIL_MS = 5 * 60 * 1000; // po nieudanym odświeżeniu nie ponawiamy przez 5 min

const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Warsaw" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  });

// Zostawiamy tylko pola potrzebne aplikacji (lista jest wielokrotnie mniejsza niż surowe dane Rossmanna)
//  n numer, lat/lng pozycja, city/street/zip adres,
//  h godziny otwarcia: 7 wpisów (pon–niedz) „08:30-20:00" albo "" gdy zamknięte,
//  cf/ct zamknięcie czasowe (od/do), u adres strony sklepu, cc Click&Collect, sg Scan&Go, r region
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
function slim(raw) {
  const list = Array.isArray(raw) ? raw : raw?.data || [];
  return list
    .filter((s) => s?.shopLocation?.latitude && s?.shopLocation?.longitude)
    .map((s) => {
      const o = s.openHours || {};
      const h = DAYS.map((d) => (o[`${d}OpenFrom`] && o[`${d}OpenTo`] ? `${o[`${d}OpenFrom`]}-${o[`${d}OpenTo`]}` : ""));
      return {
        n: s.shopNumber,
        lat: s.shopLocation.latitude,
        lng: s.shopLocation.longitude,
        city: s.address?.city || "",
        street: s.address?.street || "",
        zip: s.address?.postCode || "",
        h: h.some(Boolean) ? h : undefined,
        cf: s.closedFrom ? String(s.closedFrom).slice(0, 10) : undefined,
        ct: s.closedTo ? String(s.closedTo).slice(0, 10) : undefined,
        u: s.navigateUrlV2 || s.navigateUrl || undefined,
        cc: s.clickCollectEnabled ? 1 : undefined,
        sg: s.scanAndGoEnabled ? 1 : undefined,
        r: s.regionName || undefined,
      };
    });
}

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "pl-PL,pl;q=0.9",
  Referer: "https://www.rossmann.pl/",
};

// Jeden region. Pusta odpowiedź / 204 / 404 = region bez sklepów (to nie błąd).
async function fetchRegion(id) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`https://www.rossmann.pl/shops/api/Shops?regionId=${id}`, { headers: HEADERS });
      if (res.status === 204 || res.status === 404) return [];
      if (!res.ok) {
        const err = new Error("HTTP " + res.status);
        err.noRetry = res.status >= 400 && res.status < 500 && res.status !== 429; // blokada/błąd klienta – ponawianie nic nie da
        throw err;
      }
      const text = (await res.text()).trim();
      if (!text) return [];
      return slim(JSON.parse(text));
    } catch (e) {
      if (e.noRetry || attempt >= 2) throw e; // do 3 prób
      await sleep(300 * (attempt + 1));
    }
  }
}

async function downloadAll() {
  const byNumber = new Map();
  const failed = [];
  let error = "";
  let next = 0;
  async function worker() {
    while (next < REGIONS.length) {
      const id = REGIONS[next++];
      try {
        for (const s of await fetchRegion(id)) byNumber.set(s.n, s);
      } catch (e) {
        failed.push(id);
        error = `region ${id}: ${e.message}`;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { shops: [...byNumber.values()], failed, error };
}

export default async () => {
  const store = getStore(STORE);
  const day = today();

  let cached = null;
  try { cached = await store.get(KEY, { type: "json" }); } catch (e) { console.error("blob read", e); }

  // 1) Lista z dzisiaj już jest – oddajemy ją wszystkim bez pobierania
  if (cached && cached.date === day && cached.schema === SCHEMA) return json(cached);

  // 2) Po niedawnej nieudanej próbie nie męczymy Rossmanna – oddajemy starszą listę
  if (cached) {
    try {
      const lastFail = await store.get(KEY_FAIL, { type: "json" });
      if (lastFail && Date.now() - lastFail.at < RETRY_AFTER_FAIL_MS) {
        return json({ ...cached, stale: true, error: lastFail.error });
      }
    } catch {}
  }

  // 3) Pierwsze zapytanie w nowym dniu – pobieramy wszystko i zapisujemy dla wszystkich
  const { shops, failed, error } = await downloadAll();

  if (shops.length && !failed.length) {
    const payload = { schema: SCHEMA, date: day, updatedAt: new Date().toISOString(), shops };
    try { await store.setJSON(KEY, payload); } catch (e) { console.error("blob write", e); }
    return json(payload);
  }

  // 4) Pobieranie się nie udało (całkiem lub częściowo)
  try { await store.setJSON(KEY_FAIL, { at: Date.now(), error }); } catch {}
  if (cached) return json({ ...cached, stale: true, error }); // wczorajsza lista lepsza niż nic
  if (shops.length) {
    // niekompletna lista – pokazujemy, ale nie zapisujemy, żeby kolejne zapytanie spróbowało jeszcze raz
    return json({ schema: SCHEMA, date: day, updatedAt: new Date().toISOString(), shops, stale: true, failed, error });
  }
  return json({ error: error || "Brak danych" }, 502);
};
