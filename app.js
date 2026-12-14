// ঝটপট — ভিডিও আর অডিও ডাউনলোডার
// Talks to the Supabase Edge Function "grab", shows the files it finds, and can turn a video
// into MP3 inside the browser with ffmpeg.wasm (loaded only when someone asks for it).

const API = 'https://bergczezxoimdlqnbwja.supabase.co/functions/v1/grab';
const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
const WASM_SIZE = 32232419; // ffmpeg-core.wasm 0.12.10, unpacked (the CDN sends it compressed, ~7 MB)
const REPO = 'https://github.com/minhaj1324/jhotpot-downloade';
const HKEY = 'jhotpot.history.v1';
const LKEY = 'jhotpot.last.v1';
const YT_STUDIO = 'https://studio.youtube.com/';
const isAndroid = /android/i.test(navigator.userAgent) || navigator.userAgentData?.platform === 'Android';
const APK_URL = 'https://github.com/minhaj1324/jhotpot-downloade/releases/download/android-latest/jhotpot.apk';

// Inside the Jhotpot Android app, the page can ask the phone to do YouTube downloads and save files.
const native = window.JhotpotNative;
const inApp = Boolean(native);
const nativeCalls = new Map();
let nativeSeq = 0;
if (native) {
  native.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    const call = nativeCalls.get(m.id);
    if (!call) return;
    if (m.progress) {
      call.onProgress?.(m);
      return;
    }
    nativeCalls.delete(m.id);
    m.ok ? call.resolve(m) : call.reject(new Error(m.error || 'অ্যাপে সমস্যা হয়েছে।'));
  };
}
function callNative(msg, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++nativeSeq;
    nativeCalls.set(id, { resolve, reject, onProgress });
    native.postMessage(JSON.stringify({ ...msg, id }));
  });
}

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const BN = '০১২৩৪৫৬৭৮৯';
const bn = (v) => String(v).replace(/\d/g, (d) => BN[d]);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMES = { tiktok: 'TikTok', facebook: 'Facebook', instagram: 'Instagram', youtube: 'YouTube', twitter: 'X' };
const ICON = {
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 3v12M7 10l5 5 5-5M4 20h16"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 6h12v12H3zM15 10l6-3v10l-6-3"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 4h18v16H3z"/><path d="m3 16 5-5 4 4 3-3 6 6"/></svg>',
  bolt: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>',
};

const form = $('#f');
const input = $('#link');
const out = $('#out');
const goBtn = $('#go');
const state = { mode: 'video', q: 'max', engine: 'free', busy: false, converting: false, last: null };

// ------------------------------------------------------------------ small helpers

function extractUrl(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/https?:\/\/[^\s<>"']+/i);
  if (m) return m[0].replace(/[).,!?]+$/, '');
  if (/^(www\.|m\.|vm\.|vt\.)?[\w-]+\.(com|be|am|watch)\/\S+/i.test(t)) return `https://${t}`;
  return null;
}

function detect(link) {
  let h;
  try {
    h = new URL(link).hostname.toLowerCase();
  } catch {
    return null;
  }
  const is = (d) => h === d || h.endsWith(`.${d}`);
  if (is('tiktok.com')) return 'tiktok';
  if (is('facebook.com') || is('fb.watch') || is('fb.com')) return 'facebook';
  if (is('instagram.com') || is('instagr.am')) return 'instagram';
  if (is('youtube.com') || is('youtu.be') || is('youtube-nocookie.com')) return 'youtube';
  if (['twitter.com', 'x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'].some(is)) return 'twitter';
  return null;
}

const fmtSize = (b) =>
  !b ? '' : b >= 1048576 ? `${bn((b / 1048576).toFixed(1))} MB` : `${bn(Math.max(1, Math.round(b / 1024)))} KB`;

function fmtDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return bn(h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`);
}

function toast(msg, ms = 3800) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

function read(store, key, fallback) {
  try {
    return JSON.parse(store.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(store, key, value) {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked: the app still works without it
  }
}

// ------------------------------------------------------------------ input and options

function onInput() {
  const link = extractUrl(input.value) ?? input.value.trim();
  const p = detect(link);
  $$('#chips li').forEach((li) => li.classList.toggle('on', li.dataset.p === p));
  $('#clear').hidden = !input.value;
}

function updateQuality() {
  $('#qwrap').hidden = !(state.engine === 'cobalt' && state.mode === 'video');
}

async function loadStatus() {
  try {
    const r = await fetch(`${API}?action=status`);
    const s = await r.json();
    if (!s.ok) return;
    state.engine = s.engine;
    if (!inApp) $('#ytstar').hidden = $('#ytnote').hidden = s.engine === 'cobalt';
    updateQuality();
    if (typeof s.total === 'number' && s.total > 0) {
      $('#stats').textContent = `এ পর্যন্ত ${bn(s.total.toLocaleString('en-US'))} বার ডাউনলোড লিংক বের করা হয়েছে · ইঞ্জিন: ${
        s.engine === 'cobalt' ? 'Cobalt' : 'ফ্রি'
      }`;
    }
  } catch {
    // offline: keep the defaults
  }
}

// ------------------------------------------------------------------ lookup

function setBusy(on) {
  state.busy = on;
  goBtn.disabled = on;
  $('span', goBtn).textContent = on ? 'খোঁজা হচ্ছে…' : 'ডাউনলোড লিংক বের করুন';
}

async function search() {
  if (state.busy) return;
  const link = extractUrl(input.value) ?? input.value.trim();
  if (!link) {
    showError('আগে একটা লিংক দিন।', 'empty');
    input.focus();
    return;
  }
  if (!detect(link)) {
    showError('শুধু TikTok, Facebook, Instagram, YouTube আর X (Twitter)-এর লিংক চলে।', 'unsupported');
    return;
  }
  input.value = link;
  onInput();
  if (detect(link) === 'youtube' && inApp) {
    await nativeYouTube(link);
    return;
  }
  if (detect(link) === 'youtube') {
    // Give the engine status a moment to arrive: with Cobalt set up, YouTube runs on the server.
    await Promise.race([statusReady, new Promise((r) => setTimeout(r, 1500))]);
    if (state.engine !== 'cobalt') {
      showYouTube(link, true);
      return;
    }
  }
  setBusy(true);
  out.innerHTML = `<div class="card loading"><div class="bar wait"><i></i></div><p>${esc(NAMES[detect(link)])} থেকে ফাইল খোঁজা হচ্ছে… সাধারণত ৫–১৫ সেকেন্ড লাগে।</p></div>`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 60000);
  try {
    const qs = new URLSearchParams({ url: link, mode: state.mode, q: state.q });
    const res = await fetch(`${API}?${qs}`, { signal: ac.signal });
    const data = await res.json().catch(() => null);
    if (!data) throw new Error('bad response');
    if (!data.ok) {
      showError(data.error || 'কিছু একটা গড়বড় হয়েছে।', data.code);
      return;
    }
    state.last = { link, data };
    write(sessionStorage, LKEY, { link, data, mode: state.mode, t: Date.now() });
    addHistory(link, data);
    renderResult();
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
    autoStart();
  } catch (e) {
    showError(
      e.name === 'AbortError'
        ? 'সার্ভার সময়মতো সাড়া দেয়নি। আবার চেষ্টা করুন।'
        : 'সার্ভারে পৌঁছানো যায়নি। ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।',
      'network',
    );
  } finally {
    clearTimeout(timer);
    setBusy(false);
  }
}

const HINTS = {
  yt_blocked: `<a href="${REPO}#youtube">Cobalt সার্ভার যোগ করার নিয়ম দেখুন</a> (একবার সেট করলেই হবে)।`,
  ig_blocked: 'প্রাইভেট অ্যাকাউন্টের পোস্ট ডাউনলোড করা যায় না।',
  fb_login: 'শুধু Public (সবার জন্য খোলা) ভিডিও ডাউনলোড করা যায়। গ্রুপ বা বন্ধুদের জন্য রাখা ভিডিও আনা যায় না।',
  not_found: 'লিংকটি পুরোটা কপি হয়েছে কিনা আর পোস্টটি পাবলিক কিনা দেখুন।',
  network: 'মোবাইল ডেটা বা Wi-Fi চালু আছে কিনা দেখুন।',
};

function showError(message, code) {
  const hint = HINTS[code] ?? (code === 'empty' || code === 'unsupported' ? '' : 'লিংকটি ঠিক আছে কিনা দেখে আবার চেষ্টা করুন।');
  const retry = ['empty', 'unsupported', 'bad_url', 'yt_blocked'].includes(code)
    ? ''
    : '<button type="button" class="btn" data-retry>আবার চেষ্টা করুন</button>';
  out.innerHTML = `<div class="err"><b>${esc(message)}</b>${hint ? `<p>${hint}</p>` : ''}${retry}</div>`;
}

// ------------------------------------------------------------------ YouTube inside the Android app

async function nativeYouTube(link) {
  setBusy(true);
  out.innerHTML = `<div class="card loading"><div class="bar wait"><i></i></div><p>YouTube থেকে খোঁজা হচ্ছে… (প্রথমবার একটু বেশি সময় লাগতে পারে)</p></div>`;
  try {
    const data = await callNative({ cmd: 'yt', url: link });
    state.last = { link, data };
    addHistory(link, data);
    renderResult();
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
    autoStart();
  } catch (e) {
    showError(e.message, 'native');
  } finally {
    setBusy(false);
  }
}

const STAGES = { video: 'ভিডিও নামছে', audio: 'অডিও নামছে', download: 'নামছে', merge: 'ভিডিও আর অডিও জোড়া লাগানো হচ্ছে…', save: 'সেভ হচ্ছে…' };

async function nativeDownload(key, btn) {
  const row = btn.closest('.item');
  const prog = $('.prog', row);
  const bar = $('.bar', prog);
  const fill = $('i', bar);
  const label = $('small', prog);
  prog.hidden = false;
  btn.disabled = true;
  bar.classList.add('wait');
  label.textContent = 'শুরু হচ্ছে…';
  try {
    const done = await callNative({ cmd: 'ytdl', key }, (m) => {
      const known = m.total > 0;
      bar.classList.toggle('wait', !known);
      if (known) fill.style.width = `${Math.max(2, (m.got / m.total) * 100)}%`;
      label.textContent = `${STAGES[m.stage] ?? ''}${known ? ` ${fmtSize(m.got)} / ${fmtSize(m.total)}` : ''}`;
    });
    bar.classList.remove('wait');
    fill.style.width = '100%';
    label.textContent = `সেভ হয়েছে: Downloads/Jhotpot/${done.name}`;
  } catch (e) {
    bar.classList.remove('wait');
    fill.style.width = '0';
    label.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

// Opened from another app's Share menu: start the first download straight away.
const autoMode = new URLSearchParams(location.search).get('auto') === '1';
let autoUsed = false;
function autoStart() {
  if (!autoMode || autoUsed) return;
  autoUsed = true;
  const first = $('.list [data-native], .list a.dl', out);
  if (!first) return;
  toast('ডাউনলোড নিজে থেকেই শুরু হচ্ছে…');
  first.click();
}

// ------------------------------------------------------------------ YouTube on the website → Jhotpot app

function ytWatchUrl(link) {
  try {
    const u = new URL(link);
    const id = u.hostname.endsWith('youtu.be')
      ? u.pathname.split('/')[1]
      : u.searchParams.get('v') ?? u.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : u.href.split('#')[0];
  } catch {
    return link;
  }
}

function showYouTube(link, auto) {
  const watch = ytWatchUrl(link);
  addHistory(link, { title: 'YouTube ভিডিও', platform: 'youtube' });
  state.last = null;
  const studio = `<p class="np-alt">নিজের চ্যানেলের ভিডিও? <a href="${YT_STUDIO}" target="_blank" rel="noopener">YouTube Studio</a> থেকে অফিসিয়ালি নামাতে পারেন (Content → ⋮ → Download)।</p>`;
  if (!isAndroid) {
    out.innerHTML = `<div class="card np">
      <div class="np-head"><b>YouTube</b><h3>YouTube এখানে সরাসরি নামে না</h3>
        <p>YouTube আমাদের সার্ভারকে আটকে দেয়। Android ফোনে ঝটপট অ্যাপ দিয়ে YouTube নামানো যায়। iPhone বা কম্পিউটারের জন্য এখনো অ্যাপ নেই।</p></div>
      <div class="np-body">
        <a class="btn" href="${esc(watch)}" target="_blank" rel="noopener">YouTube-এ ভিডিওটি দেখুন</a>
        ${studio}
      </div></div>`;
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  showAppInstall(watch);
}

// Android website: YouTube downloads need the Jhotpot Android app, so point there.
function showAppInstall(yt) {
  const watch = yt && detect(yt) === 'youtube' ? ytWatchUrl(yt) : null;
  out.innerHTML = `<div class="card np">
    <div class="np-head"><b>ঝটপট অ্যাপ</b><h3>YouTube নামাতে ঝটপট অ্যাপ লাগবে</h3>
      <p>ওয়েবসাইট থেকে YouTube নামে না। ঝটপট Android অ্যাপে YouTube সহ সব সাইটের ভিডিও আর অডিও ভেতর থেকেই নামে। অ্যাপটা ফ্রি।</p></div>
    <div class="np-body">
      <a class="btn red go" href="${APK_URL}">${ICON.down}ঝটপট অ্যাপ ডাউনলোড করুন</a>
      <ol class="np-steps">
        <li>ডাউনলোড শেষে <b>jhotpot.apk</b> ফাইলটি খুলে <b>Install</b> চাপুন। ফোন অনুমতি চাইলে "এই উৎস থেকে ইনস্টল" চালু করুন</li>
        <li>ঝটপট অ্যাপ খুলে YouTube লিংক দিন</li>
        <li>অথবা YouTube-এ <b>Share</b> চাপুন, তালিকা থেকে <b>ঝটপট</b> বেছে নিন। ডাউনলোড নিজে থেকেই শুরু হবে</li>
      </ol>
      ${watch ? `<p class="np-alt">ভিডিওর লিংক: <a href="${esc(watch)}" target="_blank" rel="noopener">${esc(watch)}</a></p>` : ''}
    </div></div>`;
  out.scrollIntoView({ behavior: 'smooth', block: 'start' });
}


// ------------------------------------------------------------------ start

renderHistory();
onInput();
updateQuality();
const statusReady = loadStatus();

const params = new URLSearchParams(location.search);
const shared = extractUrl([params.get('url'), params.get('text'), params.get('title')].filter(Boolean).join(' '));
if (params.get('mode') === 'audio') {
  state.mode = 'audio';
  $('input[name="mode"][value="audio"]').checked = true;
}
if (params.get('np') === 'install') {
  // Old NewPipe links point here; show the Jhotpot app instead.
  showAppInstall(params.get('yt'));
  history.replaceState(null, '', location.pathname);
} else if (shared) {
  input.value = shared;
  onInput();
  history.replaceState(null, '', location.pathname);
  search();
} else {
  const last = read(sessionStorage, LKEY, null);
  if (last?.data && Date.now() - last.t < 5 * 3600 * 1000) {
    state.last = { link: last.link, data: last.data };
    state.mode = last.mode === 'audio' ? 'audio' : 'video';
    $(`input[name="mode"][value="${state.mode}"]`).checked = true;
    input.value = last.link;
    onInput();
    renderResult();
  }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
