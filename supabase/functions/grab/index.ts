// Jhotpot Downloader — Supabase Edge Function "grab"
//
// Finds download links for TikTok, Facebook, Instagram, YouTube and X (Twitter) posts.
//
//   GET ?url=<link>&mode=video|audio&q=max|1080|720|480|360   -> JSON: title, thumbnail, files
//   GET ?action=file&t=<token>                                -> streams one file as a download
//   GET ?action=yt&t=<token>                                  -> streams one YouTube format
//   GET ?action=status                                        -> engine in use + download count
//
// Engines
//   Cobalt (optional): set the Edge Function secrets COBALT_API_URL and COBALT_API_KEY to use
//   your own Cobalt instance first. It handles all five sites, YouTube in HD included.
//   Built-in (free): TikTok via tikwm, X via FxTwitter / VxTwitter, Facebook and Instagram from
//   their public pages, YouTube via the Android VR player API. Used when Cobalt is not set or fails.
//
// Download links handed to the browser are signed (HMAC) so this function is not an open proxy.

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

type Platform = "tiktok" | "facebook" | "instagram" | "youtube" | "twitter";
type Mode = "video" | "audio";
type Kind = "video" | "audio" | "image";

interface Item {
  kind: Kind;
  label: string;
  ext: string;
  url: string;
  direct?: string;
  quality?: string;
  size?: number;
  note?: string;
  convert?: boolean; // the app may turn this file into MP3 in the browser
}

interface Found {
  title: string;
  author?: string;
  thumb?: string;
  duration?: number;
  items: Item[];
  note?: string;
}

interface Token {
  u?: string; // file URL
  v?: string; // YouTube video id
  i?: number; // YouTube itag
  n: string; // file name
  r?: string; // referer
  e: number; // expiry (unix seconds)
}

class UserError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const VERSION = "1.0.1";
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
const FN_URL = `${SUPABASE_URL}/functions/v1/grab`;
const APP_URL = "https://minhaj1324.github.io/jhotpot-downloade/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA_CRAWLER = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const ORIGINS = new Set([
  "https://minhaj1324.github.io",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);
const HTML_HEADERS: Record<string, string> = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};
const NAMES: Record<Platform, string> = {
  tiktok: "TikTok",
  facebook: "Facebook",
  instagram: "Instagram",
  youtube: "YouTube",
  twitter: "X (Twitter)",
};
const MIME: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

const BN = "০১২৩৪৫৬৭৮৯";
const bn = (n: number | string) => String(n).replace(/\d/g, (d) => BN[+d]);
const timeout = (ms: number) => AbortSignal.timeout(ms);

// ---------------------------------------------------------------- helpers

function json(body: unknown, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function corsFor(req: Request): Headers {
  const h = new Headers();
  const o = req.headers.get("origin");
  if (o && ORIGINS.has(o)) {
    h.set("Access-Control-Allow-Origin", o);
    h.set("Vary", "Origin");
  }
  h.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  h.set("Access-Control-Allow-Headers", "apikey, authorization, content-type, x-client-info, range");
  h.set("Access-Control-Max-Age", "86400");
  return h;
}

function serverKey(): string | undefined {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, unknown>;
    if (typeof keys.default === "string") return keys.default;
    const first = Object.values(keys).find((v) => typeof v === "string");
    if (typeof first === "string") return first;
  } catch {
    // fall back to the legacy key
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? undefined;
}

function restHeaders(key: string): Record<string, string> {
  return key.startsWith("eyJ") ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
}

function jsonStr(s: string): string {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s.replace(/\\\//g, "/").replace(/\\u0025/g, "%").replace(/\\u0026/g, "&");
  }
}

function htmlDecode(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, x) => String.fromCodePoint(parseInt(x, 16)))
    .replace(/&amp;/g, "&");
}

// Undo one to three levels of JSON string escaping in a page so URLs can be read with plain regexes.
function unescapeDeep(s: string): string {
  let t = s;
  for (let i = 0; i < 3 && /\\["\\/]/.test(t); i++) {
    t = t.replace(/\\(["\\/])/g, "$1");
  }
  return t
    .replace(/\\u0026/gi, "&")
    .replace(/\\u0025/gi, "%")
    .replace(/\\u003d/gi, "=")
    .replace(/\\u003c/gi, "<")
    .replace(/\\u003e/gi, ">");
}

function meta(html: string, prop: string): string | undefined {
  const p = prop.replace(/[.:]/g, (c) => `\\${c}`);
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*?content=(?:"([^"]*)"|'([^']*)')`, "i");
  const b = new RegExp(`<meta[^>]+content=(?:"([^"]*)"|'([^']*)')[^>]*?(?:property|name)=["']${p}["']`, "i");
  const m = html.match(a) ?? html.match(b);
  const v = m?.[1] ?? m?.[2];
  return v ? htmlDecode(v) : undefined;
}

function fileName(title: string, ext: string, tag = ""): string {
  const base = (title || "jhotpot")
    .normalize("NFC")
    .replace(/\p{Variation_Selector}/gu, "")
    .replace(/[^\p{L}\p{N}\p{M} ._()-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 70)
    .trim() || "jhotpot";
  return `${base}${tag ? ` ${tag}` : ""}.${ext}`;
}

function disposition(name: string): string {
  const ext = name.split(".").pop() ?? "bin";
  let ascii = name.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\%]/g, "_").replace(/_+/g, "_");
  if (ascii.replace(/[_\s.]/g, "").length < 4) ascii = `jhotpot.${ext}`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function extFromUrl(u: string, fallback: string): string {
  const m = u.match(/\.(mp4|webm|m4a|mp3|jpe?g|png|webp|gif)(?:[?#]|$)/i);
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : fallback;
}

function extractUrl(s: string): string | undefined {
  const t = s.trim();
  const m = t.match(/https?:\/\/[^\s<>"']+/i);
  if (m) return m[0].replace(/[).,!?]+$/, "");
  if (/^(www\.|m\.|vm\.|vt\.)?[\w-]+\.(com|be|am|watch)\/\S+/i.test(t)) return `https://${t}`;
  return undefined;
}

function detect(u: URL): Platform | null {
  const h = u.hostname.toLowerCase();
  const is = (d: string) => h === d || h.endsWith(`.${d}`);
  if (is("tiktok.com")) return "tiktok";
  if (is("facebook.com") || is("fb.watch") || is("fb.com")) return "facebook";
  if (is("instagram.com") || is("instagr.am")) return "instagram";
  if (is("youtube.com") || is("youtu.be") || is("youtube-nocookie.com")) return "youtube";
  if (["twitter.com", "x.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com", "fixvx.com"].some(is)) return "twitter";
  return null;
}

function platformOf(raw: string): Platform | null {
  try {
    const s = extractUrl(raw);
    return s ? detect(new URL(s)) : null;
  } catch {
    return null;
  }
}

function asUserError(e: unknown): UserError {
  if (e instanceof UserError) return e;
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  if (/timeout|timed out|abort/i.test(msg)) {
    return new UserError("timeout", "সাইটটি সময়মতো সাড়া দেয়নি। একটু পরে আবার চেষ্টা করুন।");
  }
  console.error("internal error", msg);
  return new UserError("internal", "কিছু একটা গড়বড় হয়েছে। আবার চেষ্টা করুন।");
}

// ---------------------------------------------------------------- signed download links

const enc = new TextEncoder();
const dec = new TextDecoder();
let keyPromise: Promise<CryptoKey> | undefined;

function hmacKey(): Promise<CryptoKey> {
  if (!keyPromise) {
    const material = Deno.env.get("PROXY_SECRET") ?? `jhotpot-proxy:${serverKey() ?? SUPABASE_URL}`;
    keyPromise = crypto.subtle.importKey("raw", enc.encode(material), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
  }
  return keyPromise;
}

function b64u(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sign(p: Omit<Token, "e">, hours = 6): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify({ ...p, e: Math.floor(Date.now() / 1000) + hours * 3600 })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(), enc.encode(body)));
  return `${body}.${b64u(sig)}`;
}

async function verify(t: string | null): Promise<Token> {
  const [body, sig] = (t ?? "").split(".");
  if (!body || !sig) throw new UserError("bad_token", "ডাউনলোড লিংকটি ভাঙা।");
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", await hmacKey(), unb64u(sig), enc.encode(body));
  } catch {
    ok = false;
  }
  if (!ok) throw new UserError("bad_token", "ডাউনলোড লিংকটি সঠিক নয়।");
  const p = JSON.parse(dec.decode(unb64u(body))) as Token;
  if (!p.e || p.e < Date.now() / 1000) {
    throw new UserError("expired", "ডাউনলোড লিংকের মেয়াদ শেষ। অ্যাপে গিয়ে লিংকটি আবার খুঁজুন।");
  }
  return p;
}

async function fileLink(u: string, name: string, extra: Partial<Token> = {}): Promise<string> {
  return `${FN_URL}?action=file&t=${await sign({ u, n: name, ...extra })}`;
}

// ---------------------------------------------------------------- TikTok (tikwm)

async function tiktok(src: string): Promise<Found> {
  const r = await fetch("https://www.tikwm.com/api/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "User-Agent": UA,
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "Origin": "https://www.tikwm.com",
      "Referer": "https://www.tikwm.com/",
    },
    body: new URLSearchParams({ url: src, hd: "1" }),
    signal: timeout(15000),
  });
  if (!r.ok) throw new UserError("upstream", `TikTok থেকে তথ্য আনা যায়নি (${r.status})।`);
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => null);
  if (!j || j.code !== 0 || !j.data) {
    throw new UserError(
      "not_found",
      "TikTok ভিডিওটি পাওয়া যায়নি। লিংকটি ঠিক আছে কিনা আর ভিডিওটি পাবলিক কিনা দেখুন।",
    );
  }
  const d = j.data;
  const abs = (x?: string) =>
    !x ? undefined : /^https?:/.test(x) ? x : `https://www.tikwm.com${x.startsWith("/") ? "" : "/"}${x}`;
  const title = String(d.title ?? "").trim() || `TikTok ${d.id ?? ""}`.trim();
  const items: Item[] = [];

  if (Array.isArray(d.images) && d.images.length) {
    for (const [i, img] of (d.images as string[]).entries()) {
      items.push({
        kind: "image",
        label: `ছবি ${bn(i + 1)}`,
        ext: "jpg",
        url: await fileLink(img, fileName(title, "jpg", String(i + 1))),
        direct: img,
      });
    }
  } else {
    const hd = abs(d.hdplay);
    const sd = abs(d.play);
    // The browser makes MP3 from the smaller of the two files.
    const hdForMp3 = !sd || sd === hd || (d.hd_size > 0 && d.size > 0 && d.hd_size <= d.size);
    if (hd) {
      items.push({
        kind: "video",
        label: "ভিডিও HD",
        quality: "HD",
        ext: "mp4",
        size: d.hd_size || undefined,
        url: await fileLink(hd, fileName(title, "mp4")),
        direct: hd,
        note: "ওয়াটারমার্ক ছাড়া",
        convert: hdForMp3,
      });
    }
    if (sd && sd !== hd) {
      const smaller = hd && d.hd_size > 0 && d.size > 0 && d.size < d.hd_size;
      items.push({
        kind: "video",
        label: hd ? (smaller ? "ভিডিও (ছোট সাইজ)" : "ভিডিও (সাধারণ)") : "ভিডিও",
        quality: "SD",
        ext: "mp4",
        size: d.size || undefined,
        url: await fileLink(sd, fileName(title, "mp4", hd ? "SD" : "")),
        direct: sd,
        note: "ওয়াটারমার্ক ছাড়া",
        convert: !hdForMp3,
      });
    }
  }

  const music = abs(d.music) ?? abs(d.music_info?.play);
  if (music) {
    const mi = d.music_info ?? {};
    const name = mi.title ? `${mi.title}${mi.author ? ` - ${mi.author}` : ""}` : title;
    items.push({
      kind: "audio",
      label: "সাউন্ড MP3",
      ext: "mp3",
      url: await fileLink(music, fileName(name, "mp3")),
      direct: music,
      note: mi.title ? `TikTok সাউন্ড: ${mi.title}` : "TikTok সাউন্ড",
    });
  }
  if (!items.length) throw new UserError("not_found", "এই TikTok পোস্টে ডাউনলোড করার মতো কিছু পাওয়া যায়নি।");
  return {
    title,
    author: d.author?.nickname || d.author?.unique_id || undefined,
    thumb: abs(d.origin_cover || d.cover),
    duration: d.duration || undefined,
    items,
  };
}

// ---------------------------------------------------------------- X / Twitter (FxTwitter, VxTwitter)

interface XVideo {
  url: string;
  thumb?: string;
  dur?: number;
  variants: { url: string; bitrate?: number }[];
}

async function twitter(u: URL): Promise<Found> {
  const id = u.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1];
  if (!id) throw new UserError("bad_url", "X/Twitter পোস্টের পুরো লিংক দিন (…/status/… সহ)।");
  let title = "";
  let author: string | undefined;
  const videos: XVideo[] = [];
  const photos: string[] = [];

  try {
    const r = await fetch(`https://api.fxtwitter.com/i/status/${id}`, {
      headers: { "User-Agent": "JhotpotDownloader/1.0" },
      signal: timeout(12000),
    });
    // deno-lint-ignore no-explicit-any
    const j: any = await r.json().catch(() => null);
    const t = j?.tweet;
    if (t) {
      title = t.text ?? "";
      author = t.author ? `${t.author.name} (@${t.author.screen_name})` : undefined;
      const media = t.media?.all?.length ? t.media : t.quote?.media;
      for (const v of media?.videos ?? []) {
        videos.push({
          url: v.url,
          thumb: v.thumbnail_url,
          dur: v.duration,
          // deno-lint-ignore no-explicit-any
          variants: (v.variants ?? []).filter((x: any) => x?.url && /mp4/.test(x.content_type ?? "")).map((
            // deno-lint-ignore no-explicit-any
            x: any,
          ) => ({ url: x.url, bitrate: x.bitrate })),
        });
      }
      for (const p of media?.photos ?? []) if (p?.url) photos.push(p.url);
    }
  } catch {
    // try the next service
  }

  if (!videos.length && !photos.length) {
    try {
      const r = await fetch(`https://api.vxtwitter.com/Twitter/status/${id}`, {
        headers: { "User-Agent": "JhotpotDownloader/1.0" },
        signal: timeout(12000),
      });
      // deno-lint-ignore no-explicit-any
      const j: any = await r.json().catch(() => null);
      if (j) {
        title ||= j.text ?? "";
        author ??= j.user_name ? `${j.user_name} (@${j.user_screen_name})` : undefined;
        for (const m of j.media_extended ?? []) {
          if ((m.type === "video" || m.type === "gif") && m.url) {
            videos.push({
              url: m.url,
              thumb: m.thumbnail_url,
              dur: m.duration_millis ? m.duration_millis / 1000 : undefined,
              variants: [],
            });
          } else if (m.type === "image" && m.url) photos.push(m.url);
        }
      }
    } catch {
      // nothing more to try
    }
  }

  if (!videos.length && !photos.length) {
    throw new UserError("not_found", "এই পোস্টে কোনো ভিডিও বা ছবি পাওয়া যায়নি, অথবা পোস্টটি প্রাইভেট।");
  }

  title = title.replace(/https?:\/\/t\.co\/\S+/g, "").replace(/\s+/g, " ").trim() || `X post ${id}`;
  const items: Item[] = [];
  let thumb: string | undefined;
  let duration: number | undefined;

  for (const [i, v] of videos.entries()) {
    const n = videos.length > 1 ? ` ${bn(i + 1)}` : "";
    const list = (v.variants.length ? v.variants : [{ url: v.url }]).sort((a, b) =>
      (b.bitrate ?? 0) - (a.bitrate ?? 0)
    );
    const seen = new Set<string>();
    let k = 0;
    let lastItem: Item | undefined;
    for (const x of list) {
      if (seen.has(x.url) || k > 2) continue;
      seen.add(x.url);
      const res = x.url.match(/\/(\d+)x(\d+)\//);
      const q = res ? `${Math.min(+res[1], +res[2])}p` : "";
      lastItem = {
        kind: "video",
        label: `ভিডিও${n}${q ? ` ${q}` : ""}`,
        quality: q || undefined,
        ext: "mp4",
        url: await fileLink(x.url, fileName(title, "mp4", `${n.trim()} ${q}`.trim())),
        direct: x.url,
      };
      items.push(lastItem);
      k++;
    }
    // The browser makes MP3 from the smallest copy of the first video.
    if (i === 0 && lastItem) lastItem.convert = true;
    thumb ??= v.thumb;
    duration ??= v.dur;
  }

  for (const [i, p] of photos.entries()) {
    const ext = extFromUrl(p, "jpg");
    const big = /pbs\.twimg\.com\/media\//.test(p) ? `${p.replace(/\?.*$/, "")}?name=orig` : p;
    items.push({
      kind: "image",
      label: `ছবি ${bn(i + 1)}`,
      ext,
      url: await fileLink(big, fileName(title, ext, String(i + 1))),
      direct: big,
    });
    thumb ??= p;
  }

  return { title, author, thumb, duration, items };
}

// ---------------------------------------------------------------- Facebook (public pages)

function pick(src: string, ...res: RegExp[]): string | undefined {
  for (const re of res) {
    const m = src.match(re);
    if (m?.[1]) return jsonStr(m[1]);
  }
  return undefined;
}

async function facebook(u: URL): Promise<Found> {
  let html = "";
  let finalUrl = u.href;
  try {
    const r = await fetch(u.href, { headers: HTML_HEADERS, redirect: "follow", signal: timeout(15000) });
    finalUrl = r.url || u.href;
    html = await r.text();
  } catch {
    // try the crawler view below
  }

  const HD = [
    /"browser_native_hd_url":"([^"]+)"/,
    /"playable_url_quality_hd":"([^"]+)"/,
    /hd_src(?:_no_ratelimit)?:"([^"]+)"/,
  ];
  const SD = [/"browser_native_sd_url":"([^"]+)"/, /"playable_url":"([^"]+)"/, /sd_src(?:_no_ratelimit)?:"([^"]+)"/];
  const AUDIO = [
    /"mime_type":"audio\\?\/mp4"[^{}]*?"base_url":"([^"]+)"/,
    /"base_url":"([^"]+)"[^{}]*?"mime_type":"audio\\?\/mp4"/,
  ];

  let hd = pick(html, ...HD);
  let sd = pick(html, ...SD);
  let audio = pick(html, ...AUDIO);
  let title = meta(html, "og:title") ?? "";
  let thumb = meta(html, "og:image") ?? pick(html, /"preferred_thumbnail":\{"image":\{"uri":"([^"]+)"/);

  if (!hd && !sd) {
    // Facebook shows its own link-preview crawler a lighter page that often carries the video.
    try {
      const r = await fetch(finalUrl, {
        headers: { "User-Agent": UA_CRAWLER, "Accept": "text/html" },
        redirect: "follow",
        signal: timeout(12000),
      });
      const h2 = await r.text();
      hd = pick(h2, ...HD);
      sd = pick(h2, ...SD) ?? meta(h2, "og:video:secure_url") ?? meta(h2, "og:video:url") ?? meta(h2, "og:video");
      audio ??= pick(h2, ...AUDIO);
      title ||= meta(h2, "og:title") ?? "";
      thumb ??= meta(h2, "og:image");
      html ||= h2;
    } catch {
      // fall through to the error below
    }
  }

  if (!hd && !sd) {
    const login = /login_form|\/login\/\?next=|"loginFormHeader"|id="login_popup_cta_form"/.test(html);
    throw new UserError(
      login ? "fb_login" : "not_found",
      login
        ? "Facebook ভিডিওটি দেখাতে লগইন চাইছে। শুধু পাবলিক ভিডিও ডাউনলোড করা যায়।"
        : "Facebook ভিডিওটি পাওয়া যায়নি। ভিডিওটি পাবলিক কিনা দেখুন।",
    );
  }

  title = title
    .replace(/\s*\|\s*Facebook\s*$/i, "")
    .replace(/^[\d.,]+\s*[KMB]?\s+views?\s*·\s*[\d.,]+\s*[KMB]?\s+reactions?\s*\|\s*/i, "")
    .replace(/\s+/g, " ")
    .trim() || "Facebook video";
  const items: Item[] = [];
  const sdOnly = sd && sd !== hd ? sd : undefined;
  if (hd) {
    items.push({
      kind: "video",
      label: "ভিডিও HD",
      quality: "HD",
      ext: "mp4",
      url: await fileLink(hd, fileName(title, "mp4")),
      direct: hd,
      convert: !audio && !sdOnly,
    });
  }
  if (sdOnly) {
    items.push({
      kind: "video",
      label: hd ? "ভিডিও (ছোট সাইজ)" : "ভিডিও",
      quality: "SD",
      ext: "mp4",
      url: await fileLink(sdOnly, fileName(title, "mp4", hd ? "SD" : "")),
      direct: sdOnly,
      convert: !audio,
    });
  }
  if (audio) {
    items.push({
      kind: "audio",
      label: "অডিও M4A",
      ext: "m4a",
      url: await fileLink(audio, fileName(title, "m4a")),
      direct: audio,
      convert: true,
    });
  }
  return { title, thumb, items };
}

// ---------------------------------------------------------------- Instagram (public embed / graphql)

// deno-lint-ignore no-explicit-any
async function igGraphql(code: string): Promise<any> {
  const lsd = "AVqbxe3J_YA";
  const body = new URLSearchParams({
    av: "0",
    __d: "www",
    __user: "0",
    __a: "1",
    __req: "3",
    dpr: "2",
    __ccg: "UNKNOWN",
    __comet_req: "7",
    lsd,
    jazoest: "2957",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "PolarisPostActionLoadPostQueryQuery",
    variables: JSON.stringify({
      shortcode: code,
      fetch_tagged_user_count: null,
      hoisted_comment_id: null,
      hoisted_reply_id: null,
    }),
    server_timestamps: "true",
    doc_id: "8845758582119845",
  });
  const r = await fetch("https://www.instagram.com/graphql/query", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Accept": "*/*",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-FB-LSD": lsd,
      "X-IG-App-ID": "936619743392459",
      "X-ASBD-ID": "129477",
      "X-FB-Friendly-Name": "PolarisPostActionLoadPostQueryQuery",
      "Origin": "https://www.instagram.com",
      "Referer": `https://www.instagram.com/p/${code}/`,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
    body,
    signal: timeout(12000),
  });
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => null);
  return j?.data?.xdt_shortcode_media ?? j?.data?.shortcode_media ?? null;
}

async function instagram(u: URL): Promise<Found> {
  let url = u;
  if (/^\/share\//.test(u.pathname)) {
    try {
      const r = await fetch(u.href, { headers: HTML_HEADERS, redirect: "follow", signal: timeout(12000) });
      url = new URL(r.url);
      await r.body?.cancel();
    } catch {
      // keep the original link
    }
  }
  const code = url.pathname.match(/\/(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})/)?.[1];
  if (!code) throw new UserError("bad_url", "Instagram পোস্ট বা রিল-এর লিংক দিন (…/p/… বা …/reel/…)।");

  const videos: string[] = [];
  const images: string[] = [];
  let title = "";
  let author: string | undefined;
  let thumb: string | undefined;
  const clean = (s: string) => htmlDecode(s.replace(/\\u0026/gi, "&"));

  // 1) Public GraphQL endpoint (works for most public posts and reels)
  try {
    const m = await igGraphql(code);
    if (m) {
      // deno-lint-ignore no-explicit-any
      const nodes: any[] = m.edge_sidecar_to_children?.edges?.map((e: any) => e.node) ?? [m];
      for (const n of nodes) {
        if (n.is_video && n.video_url) videos.push(n.video_url);
        else if (n.display_url) images.push(n.display_url);
      }
      thumb = m.display_url;
      author = m.owner?.username;
      title = m.edge_media_to_caption?.edges?.[0]?.node?.text ?? "";
    }
  } catch {
    // try the embed page
  }

  // 2) Public embed page
  if (!videos.length && !images.length) {
    try {
      const r = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, {
        headers: { ...HTML_HEADERS, "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Site": "cross-site" },
        signal: timeout(15000),
      });
      const raw = await r.text();
      const t = unescapeDeep(raw);
      for (const m of t.matchAll(/"video_url":"(https:[^"]+)"/g)) videos.push(clean(m[1]));
      if (!videos.length) {
        for (const m of t.matchAll(/"display_url":"(https:[^"]+)"/g)) images.push(clean(m[1]));
        const img = raw.match(/class="EmbeddedMediaImage"[^>]*?src="([^"]+)"/)?.[1];
        if (img && !images.length) images.push(htmlDecode(img));
      }
      thumb ??= t.match(/"display_url":"(https:[^"]+)"/)?.[1]?.replace(/\\u0026/gi, "&");
      author ??= t.match(/"owner":\{[^{}]*?"username":"([^"]+)"/)?.[1] ??
        raw.match(/class="UsernameText"[^>]*>([^<]+)</)?.[1];
      const cap = t.match(/"edge_media_to_caption":\{"edges":\[\{"node":\{"text":"((?:[^"\\]|\\.)*)"/)?.[1];
      if (cap) title ||= jsonStr(cap);
    } catch {
      // nothing more to try
    }
  }

  const uniq = (a: string[]) => [...new Set(a)];
  const vids = uniq(videos);
  const pics = vids.length ? [] : uniq(images);
  if (!vids.length && !pics.length) {
    throw new UserError(
      "ig_blocked",
      "Instagram এখন এই সার্ভারকে পোস্টটি দেখাচ্ছে না। পোস্টটি পাবলিক হলে একটু পরে আবার চেষ্টা করুন।",
    );
  }

  title = title.replace(/\s+/g, " ").trim().slice(0, 120) || `Instagram ${code}`;
  const items: Item[] = [];
  for (const [i, v] of vids.entries()) {
    const n = vids.length > 1 ? ` ${bn(i + 1)}` : "";
    items.push({
      kind: "video",
      label: `ভিডিও${n}`,
      ext: "mp4",
      url: await fileLink(v, fileName(title, "mp4", n.trim())),
      direct: v,
      convert: i === 0,
    });
  }
  for (const [i, p] of pics.entries()) {
    const ext = extFromUrl(p, "jpg");
    items.push({
      kind: "image",
      label: `ছবি ${bn(i + 1)}`,
      ext,
      url: await fileLink(p, fileName(title, ext, String(i + 1))),
      direct: p,
    });
  }
  return { title, author, thumb: thumb ?? pics[0], items };
}

// ---------------------------------------------------------------- YouTube (Android VR player API)

const YT = {
  name: "ANDROID_VR",
  id: "28",
  version: "1.65.10",
  ua:
    "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
  extra: { deviceMake: "Oculus", deviceModel: "Quest 3", androidSdkVersion: 32, osName: "Android", osVersion: "12L" },
};

function ytId(u: URL): string | undefined {
  if (u.hostname.endsWith("youtu.be")) return u.pathname.split("/")[1];
  return u.searchParams.get("v") ?? u.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/)?.[1];
}

// deno-lint-ignore no-explicit-any
async function ytPlayer(id: string): Promise<any> {
  const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": YT.ua,
      "X-YouTube-Client-Name": YT.id,
      "X-YouTube-Client-Version": YT.version,
      "Origin": "https://www.youtube.com",
    },
    body: JSON.stringify({
      videoId: id,
      context: {
        client: {
          clientName: YT.name,
          clientVersion: YT.version,
          hl: "en",
          gl: "US",
          timeZone: "UTC",
          utcOffsetMinutes: 0,
          userAgent: YT.ua,
          ...YT.extra,
        },
      },
      playbackContext: { contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" } },
      contentCheckOk: true,
      racyCheckOk: true,
    }),
    signal: timeout(15000),
  });
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => null);
  const st = j?.playabilityStatus?.status;
  if (st === "OK" && j.streamingData) return j;
  const reason = j?.playabilityStatus?.reason ?? st ?? `HTTP ${r.status}`;
  console.warn("youtube player refused", id, st, reason);
  if (st === "LOGIN_REQUIRED" || /bot|sign in/i.test(String(reason))) {
    throw new UserError("yt_blocked", "YouTube এখন এই সার্ভার থেকে ডাউনলোড আটকে দিচ্ছে।");
  }
  throw new UserError("yt_unavailable", `YouTube ভিডিওটি পাওয়া যায়নি (${reason})।`);
}

async function youtube(u: URL): Promise<Found> {
  const id = ytId(u);
  if (!id || !/^[\w-]{11}$/.test(id)) throw new UserError("bad_url", "YouTube ভিডিওর লিংক দিন।");
  const j = await ytPlayer(id);
  const d = j.videoDetails ?? {};
  const title = d.title ?? `YouTube ${id}`;
  // deno-lint-ignore no-explicit-any
  const muxed = (j.streamingData.formats ?? []).filter((f: any) => f.url && /^video\/mp4/.test(f.mimeType ?? ""))
    // deno-lint-ignore no-explicit-any
    .sort((a: any, b: any) => (b.height ?? 0) - (a.height ?? 0));
  const audio = (j.streamingData.adaptiveFormats ?? [])
    // deno-lint-ignore no-explicit-any
    .filter((f: any) => f.url && /^audio\/mp4/.test(f.mimeType ?? ""))
    // deno-lint-ignore no-explicit-any
    .sort((a: any, b: any) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

  const items: Item[] = [];
  for (const f of muxed) {
    const q = f.qualityLabel ?? `${f.height}p`;
    items.push({
      kind: "video",
      label: `ভিডিও ${q}`,
      quality: q,
      ext: "mp4",
      size: +f.contentLength || undefined,
      url: `${FN_URL}?action=yt&t=${await sign({ v: id, i: f.itag, n: fileName(title, "mp4", q) })}`,
      convert: items.length === 0,
    });
  }
  if (audio[0]) {
    const f = audio[0];
    items.push({
      kind: "audio",
      label: "অডিও M4A",
      quality: `${Math.round((f.averageBitrate ?? f.bitrate ?? 128000) / 1000)}kbps`,
      ext: "m4a",
      size: +f.contentLength || undefined,
      url: `${FN_URL}?action=yt&t=${await sign({ v: id, i: f.itag, n: fileName(title, "m4a") })}`,
      convert: true,
    });
  }
  if (!items.length) throw new UserError("yt_blocked", "YouTube এই ভিডিওর কোনো ফাইল দিচ্ছে না।");
  return {
    title,
    author: d.author,
    thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: +d.lengthSeconds || undefined,
    items,
    note: COBALT() ? undefined : "ফ্রি ইঞ্জিনে YouTube ভিডিও 360p পর্যন্ত আসে। HD চাইলে Cobalt সার্ভার যোগ করতে হবে।",
  };
}

// ---------------------------------------------------------------- Cobalt (optional, self-hosted)

const COBALT = () => (Deno.env.get("COBALT_API_URL") ?? "").trim().replace(/\/+$/, "");

const COBALT_ERRORS: [RegExp, string][] = [
  [/auth/, "Cobalt সার্ভারের API key ঠিক নেই।"],
  [/rate_exceeded/, "Cobalt সার্ভারে এখন অনেক রিকোয়েস্ট। একটু পরে চেষ্টা করুন।"],
  [/link\.(invalid|unsupported)|service\.unsupported/, "এই লিংকটি সাপোর্ট করে না।"],
  [/too_long/, "ভিডিওটি অনেক লম্বা।"],
  [/youtube/, "YouTube এখন Cobalt সার্ভারকেও আটকাচ্ছে।"],
  [
    /unavailable|private|age|region|fetch\.empty/,
    "ভিডিওটি পাওয়া যায়নি, প্রাইভেট, অথবা আপনার অঞ্চলে বন্ধ।",
  ],
  [/fetch\.(fail|critical|rate)/, "সাইট থেকে ভিডিও আনা যায়নি। একটু পরে চেষ্টা করুন।"],
];

async function viaCobalt(src: string, mode: Mode, q: string): Promise<Found> {
  const key = Deno.env.get("COBALT_API_KEY");
  const r = await fetch(`${COBALT()}/`, {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      ...(key ? { "Authorization": `Api-Key ${key}` } : {}),
    },
    body: JSON.stringify({
      url: src,
      downloadMode: mode === "audio" ? "audio" : "auto",
      audioFormat: "mp3",
      audioBitrate: "192",
      videoQuality: /^\d+$/.test(q) ? q : "1080",
      filenameStyle: "pretty",
      youtubeVideoCodec: "h264",
      alwaysProxy: true,
      tiktokFullAudio: true,
    }),
    signal: timeout(30000),
  });
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => null);
  if (!j) throw new UserError("cobalt", `Cobalt সার্ভার সাড়া দেয়নি (${r.status})।`);
  if (j.status === "error") {
    const code = String(j.error?.code ?? "unknown");
    throw new UserError(`cobalt:${code}`, COBALT_ERRORS.find(([re]) => re.test(code))?.[1] ?? `Cobalt: ${code}`);
  }
  const kindOf = (name: string): Kind =>
    /\.(mp3|m4a|ogg|opus|wav)$/i.test(name) ? "audio" : /\.(jpe?g|png|webp|gif)$/i.test(name) ? "image" : "video";
  const items: Item[] = [];
  if (j.status === "tunnel" || j.status === "redirect") {
    const name: string = j.filename ?? (mode === "audio" ? "audio.mp3" : "video.mp4");
    const kind = kindOf(name);
    const ext = (name.split(".").pop() ?? "mp4").toLowerCase();
    items.push({
      kind,
      label: kind === "audio" ? `অডিও ${ext.toUpperCase()}` : `ভিডিও${/^\d+$/.test(q) ? ` ${q}p` : " HD"}`,
      ext,
      url: j.url,
      convert: kind === "video",
    });
    return { title: name.replace(/\.[^.]+$/, ""), items };
  }
  if (j.status === "picker") {
    for (const [i, p] of (j.picker ?? []).entries()) {
      const kind: Kind = p.type === "photo" ? "image" : "video";
      items.push({
        kind,
        label: kind === "image" ? `ছবি ${bn(i + 1)}` : `ভিডিও ${bn(i + 1)}`,
        ext: kind === "image" ? "jpg" : "mp4",
        url: p.url,
      });
    }
    if (j.audio) items.push({ kind: "audio", label: "অডিও MP3", ext: "mp3", url: j.audio });
    return { title: String(j.audioFilename ?? "").replace(/\.[^.]+$/, ""), items };
  }
  if (j.status === "local-processing" && Array.isArray(j.tunnel) && j.tunnel.length === 1) {
    const name: string = j.output?.filename ?? "video.mp4";
    const kind = kindOf(name);
    items.push({
      kind,
      label: kind === "audio" ? "অডিও" : "ভিডিও",
      ext: (name.split(".").pop() ?? "mp4").toLowerCase(),
      url: j.tunnel[0],
    });
    return { title: name.replace(/\.[^.]+$/, ""), items };
  }
  throw new UserError("cobalt", `Cobalt থেকে অচেনা উত্তর এসেছে (${j.status})।`);
}

async function oembed(platform: Platform, src: string): Promise<Partial<Found>> {
  const ep = platform === "youtube"
    ? `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(src)}`
    : platform === "tiktok"
    ? `https://www.tiktok.com/oembed?url=${encodeURIComponent(src)}`
    : null;
  if (!ep) return {};
  try {
    const r = await fetch(ep, { headers: { "User-Agent": UA }, signal: timeout(5000) });
    // deno-lint-ignore no-explicit-any
    const j: any = await r.json();
    return { title: j.title, author: j.author_name, thumb: j.thumbnail_url };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- main lookup

const FREE: Record<Platform, (u: URL) => Promise<Found>> = {
  tiktok: (u) => tiktok(u.href),
  twitter: twitter,
  facebook: facebook,
  instagram: instagram,
  youtube: youtube,
};

type Grabbed = Found & { platform: Platform; engine: "cobalt" | "free" };

async function grab(raw: string, mode: Mode, q: string): Promise<Grabbed> {
  const src = extractUrl(raw);
  if (!src) throw new UserError("bad_url", "একটা সঠিক লিংক দিন।");
  let u: URL;
  try {
    u = new URL(src);
  } catch {
    throw new UserError("bad_url", "লিংকটি সঠিক নয়।");
  }
  const platform = detect(u);
  if (!platform) {
    throw new UserError("unsupported", "শুধু TikTok, Facebook, Instagram, YouTube আর X (Twitter)-এর লিংক চলে।");
  }

  let cobaltError: UserError | undefined;
  if (COBALT()) {
    try {
      const [found, info] = await Promise.all([viaCobalt(u.href, mode, q), oembed(platform, u.href)]);
      return {
        ...found,
        platform,
        engine: "cobalt",
        title: info.title || found.title || NAMES[platform],
        author: info.author ?? found.author,
        thumb: info.thumb ?? found.thumb,
      };
    } catch (e) {
      cobaltError = asUserError(e);
      console.warn("cobalt failed", cobaltError.code);
    }
  }

  try {
    return { ...(await FREE[platform](u)), platform, engine: "free" };
  } catch (e) {
    const err = asUserError(e);
    if (cobaltError && err.code === "internal") throw cobaltError;
    if (!COBALT() && (err.code === "yt_blocked" || err.code === "ig_blocked")) {
      err.message += ` ${NAMES[platform]}-এর জন্য নিজের Cobalt সার্ভার যোগ করলে এটা ঠিকমতো চলবে।`;
    }
    throw err;
  }
}

// ---------------------------------------------------------------- streaming downloads

function isPrivateHost(h: string): boolean {
  return /^(localhost|.*\.local|.*\.internal|.*\.supabase\.co|\d{1,3}(\.\d{1,3}){3}|\[.*\])$/i.test(h);
}

async function streamFile(p: Token, req: Request): Promise<Response> {
  const target = new URL(p.u ?? "");
  if (target.protocol !== "https:" || isPrivateHost(target.hostname)) {
    throw new UserError("bad_url", "এই ফাইলটি আনা যাবে না।");
  }
  const headers: Record<string, string> = { "User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "identity" };
  if (p.r) headers["Referer"] = p.r;
  const range = req.headers.get("range");
  if (range) headers["Range"] = range;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  let up: Response;
  try {
    up = await fetch(target, { headers, redirect: "follow", signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
  const ct = (up.headers.get("content-type") ?? "").toLowerCase();
  if ((!up.ok && up.status !== 206) || ct.startsWith("text/html")) {
    await up.body?.cancel();
    throw new UserError("upstream", `ফাইলটি আনা যায়নি (${up.status})। অ্যাপে গিয়ে লিংকটি আবার খুঁজুন।`);
  }

  const h = new Headers();
  for (const k of ["content-length", "content-range", "accept-ranges"]) {
    const v = up.headers.get(k);
    if (v) h.set(k, v);
  }
  const ext = (p.n.split(".").pop() ?? "").toLowerCase();
  h.set(
    "Content-Type",
    !ct || ct.startsWith("text/") || ct.includes("octet-stream") ? (MIME[ext] ?? "application/octet-stream") : ct,
  );
  h.set("Content-Disposition", disposition(p.n));
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Access-Control-Expose-Headers", "Content-Length, Content-Disposition, Content-Range");
  h.set("Cache-Control", "private, max-age=600");
  return new Response(up.body, { status: up.status, headers: h });
}

async function streamYouTube(p: Token): Promise<Response> {
  const j = await ytPlayer(p.v ?? "");
  const all = [...(j.streamingData.formats ?? []), ...(j.streamingData.adaptiveFormats ?? [])];
  // deno-lint-ignore no-explicit-any
  const f = all.find((x: any) => x.itag === p.i && x.url);
  if (!f) throw new UserError("yt_format", "এই কোয়ালিটি এখন আর পাওয়া যাচ্ছে না। আবার খুঁজুন।");

  const total = Number(f.contentLength) || 0;
  const headers = { "User-Agent": YT.ua, "Accept": "*/*", "Accept-Encoding": "identity" };
  const h = new Headers({
    "Content-Type": String(f.mimeType ?? "application/octet-stream").split(";")[0],
    "Content-Disposition": disposition(p.n),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Disposition",
    "Cache-Control": "no-store",
  });

  if (!total) {
    const up = await fetch(f.url, { headers });
    if (!up.ok || !up.body) throw new UserError("upstream", `YouTube ফাইল আনা যায়নি (${up.status})।`);
    return new Response(up.body, { headers: h });
  }

  // YouTube serves big files fastest in ranges, so fetch ~8 MB at a time and stream them in order.
  const CHUNK = 8 * 1024 * 1024;
  let pos = 0;
  const open = async () => {
    const end = Math.min(pos + CHUNK, total) - 1;
    const r = await fetch(`${f.url}&range=${pos}-${end}`, { headers });
    if (!r.ok || !r.body) throw new UserError("upstream", `YouTube ফাইল আনা যায়নি (${r.status})।`);
    pos = end + 1;
    return r.body.getReader();
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = await open();
  h.set("Content-Length", String(total));

  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      while (true) {
        if (!reader) {
          if (pos >= total) {
            ctrl.close();
            return;
          }
          reader = await open();
        }
        const { value, done } = await reader.read();
        if (done) {
          reader = null;
          continue;
        }
        ctrl.enqueue(value);
        return;
      }
    },
    cancel() {
      reader?.cancel().catch(() => {});
    },
  });
  return new Response(body, { headers: h });
}

// Supabase serves text/html from functions as plain text, so the error page is plain text.
function errorPage(message: string): string {
  return `ডাউনলোড হয়নি\n\n${message}\n\nঝটপট অ্যাপে ফিরে গিয়ে আবার চেষ্টা করুন:\n${APP_URL}\n`;
}

// ---------------------------------------------------------------- logging and status

function log(row: Record<string, unknown>): void {
  const key = serverKey();
  if (!key || !SUPABASE_URL) return;
  const p = fetch(`${SUPABASE_URL}/rest/v1/downloads`, {
    method: "POST",
    headers: { ...restHeaders(key), "Content-Type": "application/json", "Prefer": "return=minimal" },
    body: JSON.stringify(row),
  })
    .then((r) => r.body?.cancel())
    .catch(() => {});
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p);
}

async function status() {
  let total: number | null = null;
  const key = serverKey();
  if (key) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/downloads?select=id&ok=is.true`, {
        method: "HEAD",
        headers: { ...restHeaders(key), "Prefer": "count=exact" },
        signal: timeout(5000),
      });
      total = Number(r.headers.get("content-range")?.split("/")[1]) || 0;
    } catch {
      total = null;
    }
  }
  return { ok: true, version: VERSION, engine: COBALT() ? "cobalt" : "free", total };
}

// ---------------------------------------------------------------- server

Deno.serve(async (req) => {
  const h = corsFor(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "GET" && req.method !== "HEAD") return json({ ok: false, error: "GET only" }, 405, h);

  const url = new URL(req.url);
  const action = url.searchParams.get("action");

  if (action === "file" || action === "yt") {
    try {
      const p = await verify(url.searchParams.get("t"));
      return action === "yt" ? await streamYouTube(p) : await streamFile(p, req);
    } catch (e) {
      const err = asUserError(e);
      return new Response(errorPage(err.message), {
        status: err.code === "expired" ? 410 : err.code === "bad_token" ? 403 : 502,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" },
      });
    }
  }

  const origin = req.headers.get("origin");
  if (origin && !ORIGINS.has(origin)) {
    return json({ ok: false, error: "এই ওয়েবসাইট থেকে ব্যবহারের অনুমতি নেই।" }, 403, h);
  }
  if (action === "status") return json(await status(), 200, h);

  const raw = url.searchParams.get("url") ?? "";
  const mode: Mode = url.searchParams.get("mode") === "audio" ? "audio" : "video";
  const q = url.searchParams.get("q") ?? "max";
  const started = Date.now();
  try {
    const r = await grab(raw, mode, q);
    log({ platform: r.platform, mode, engine: r.engine, ok: true, title: r.title.slice(0, 200) });
    return json({ ok: true, ...r, ms: Date.now() - started }, 200, h);
  } catch (e) {
    const err = asUserError(e);
    log({
      platform: platformOf(raw) ?? "unknown",
      mode,
      engine: COBALT() ? "cobalt" : "free",
      ok: false,
      error: `${err.code}: ${err.message}`.slice(0, 500),
      source_url: raw.slice(0, 500),
    });
    return json({ ok: false, code: err.code, error: err.message }, 200, h);
  }
});
