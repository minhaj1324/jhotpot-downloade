// ঝটপট — ভিডিও আর অডিও ডাউনলোডার
// Talks to the Supabase Edge Function "grab", shows the files it finds, and can turn a video
// into MP3 inside the browser with ffmpeg.wasm (loaded only when someone asks for it).

const API = 'https://bergczezxoimdlqnbwja.supabase.co/functions/v1/grab';
const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
const WASM_SIZE = 32232419; // ffmpeg-core.wasm 0.12.10, unpacked (the CDN sends it compressed, ~7 MB)
const REPO = 'https://github.com/minhaj1324/jhotpot-downloade';
const HKEY = 'jhotpot.history.v1';
const LKEY = 'jhotpot.last.v1';
const NEWPIPE_APK = 'https://github.com/TeamNewPipe/NewPipe/releases/latest';
const NEWPIPE_FDROID = 'https://f-droid.org/packages/org.schabi.newpipe/';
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

// ------------------------------------------------------------------ YouTube → NewPipe (Android)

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

// An Android intent link: opens the video in NewPipe, or comes back here with install help if NewPipe is missing.
function newPipeIntent(link) {
  const u = new URL(ytWatchUrl(link));
  const back = new URL(location.pathname, location.origin);
  back.searchParams.set('np', 'install');
  back.searchParams.set('yt', u.href);
  return `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=https;package=org.schabi.newpipe;S.browser_fallback_url=${encodeURIComponent(back.href)};end`;
}

function showYouTube(link, auto) {
  const watch = ytWatchUrl(link);
  addHistory(link, { title: 'YouTube ভিডিও', platform: 'youtube' });
  state.last = null;
  const studio = `<p class="np-alt">নিজের চ্যানেলের ভিডিও? <a href="${YT_STUDIO}" target="_blank" rel="noopener">YouTube Studio</a> থেকে অফিসিয়ালি নামাতে পারেন (Content → ⋮ → Download)।</p>`;
  if (!isAndroid) {
    out.innerHTML = `<div class="card np">
      <div class="np-head"><b>YouTube</b><h3>YouTube এখানে সরাসরি নামে না</h3>
        <p>YouTube আমাদের সার্ভারকে আটকে দেয়। Android ফোনে ঝটপট-এ YouTube লিংক দিলে সেটা ফ্রি NewPipe অ্যাপে খুলে যায়, সেখান থেকে ভিডিও বা অডিও নামানো যায়। iPhone বা কম্পিউটারে NewPipe চলে না।</p></div>
      <div class="np-body">
        <a class="btn" href="${esc(watch)}" target="_blank" rel="noopener">YouTube-এ ভিডিওটি দেখুন</a>
        ${studio}
      </div></div>`;
    out.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const intent = newPipeIntent(link);
  const canOpen = auto && (!navigator.userActivation || navigator.userActivation.isActive);
  out.innerHTML = `<div class="card np"${canOpen ? ' data-opened="auto"' : ''}>
    <div class="np-head"><b>YouTube</b><h3>${canOpen ? 'NewPipe অ্যাপে খোলা হচ্ছে…' : 'NewPipe অ্যাপে খুলুন'}</h3>
      <p>YouTube আমাদের সার্ভারকে আটকে দেয়, তাই YouTube ভিডিও নামবে আপনার ফোনের NewPipe অ্যাপ দিয়ে।</p></div>
    <div class="np-body">
      <a class="btn red go" id="npOpen" href="${esc(intent)}">${ICON.down}NewPipe-এ খুলুন</a>
      <ol class="np-steps">
        <li>NewPipe-এ ভিডিওর নিচে <b>Download</b> চাপুন</li>
        <li><b>Video</b> বা শুধু গান/কথার জন্য <b>Audio</b> বেছে নিন</li>
        <li><b>OK</b> চাপুন, ফাইল ফোনে সেভ হয়ে যাবে</li>
      </ol>
      <p class="np-alt">NewPipe নেই? <a href="${NEWPIPE_APK}" target="_blank" rel="noopener">ফ্রি ইনস্টল করুন</a></p>
      <p class="np-alt">আরও সহজ: <a href="${APK_URL}">ঝটপট Android অ্যাপ</a> ইনস্টল করলে YouTube ঝটপট-এর ভেতর থেকেই নামবে।</p>
      ${studio}
    </div></div>`;
  out.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (canOpen) location.href = intent;
}

function showNewPipeInstall(yt) {
  const watch = yt && detect(yt) === 'youtube' ? ytWatchUrl(yt) : null;
  out.innerHTML = `<div class="card np">
    <div class="np-head"><b>NewPipe</b><h3>আপনার ফোনে NewPipe নেই</h3>
      <p>YouTube ভিডিও নামাতে একবার NewPipe ইনস্টল করে নিন। এটা ফ্রি আর ওপেন-সোর্স, তবে Play Store-এ নেই।</p></div>
    <div class="np-body">
      <a class="btn red go" href="${NEWPIPE_APK}" target="_blank" rel="noopener">${ICON.down}NewPipe ডাউনলোড করুন</a>
      <ol class="np-steps">
        <li>যে পেজ খুলবে তার <b>Assets</b> অংশে <b>NewPipe_v…apk</b> ফাইলটি চাপুন</li>
        <li>ডাউনলোড শেষে ফাইলটি খুলে <b>Install</b> চাপুন। ফোন অনুমতি চাইলে "এই উৎস থেকে ইনস্টল" চালু করুন</li>
        <li>ইনস্টল হলে ঝটপট-এ ফিরে নিচের বাটন চাপুন</li>
      </ol>
      ${watch ? `<a class="btn" id="npRetry" href="${esc(newPipeIntent(watch))}">NewPipe-এ ভিডিওটি খুলুন</a>` : ''}
      <p class="np-alt">অন্য উপায়: <a href="${NEWPIPE_FDROID}" target="_blank" rel="noopener">F-Droid</a> থেকেও NewPipe পাওয়া যায়।</p>
    </div></div>`;
  if (watch) {
    input.value = watch;
    onInput();
  }
  out.scrollIntoView({ block: 'start' });
}

// ------------------------------------------------------------------ results

function convertSource(items) {
  if (state.engine === 'cobalt' && state.mode === 'audio') return null;
  if (items.some((it) => it.key)) return null; // YouTube in the app: M4A audio is offered instead
  const audio = items.find((it) => it.kind === 'audio' && it.ext !== 'mp3');
  if (audio) return audio;
  const videos = items.filter((it) => it.kind === 'video');
  if (!videos.length) return null;
  return videos.find((it) => it.convert) ??
    videos.reduce((a, b) => ((a.size ?? Infinity) <= (b.size ?? Infinity) ? a : b));
}

function itemRow(it) {
  const bits = [it.quality && !it.label.includes(it.quality) ? it.quality : '', fmtSize(it.size), it.note]
    .filter(Boolean)
    .join(' · ');
  const icon = ICON[it.kind] ?? ICON.video;
  if (it.key) {
    return `<li class="item">
    <div class="meta"><b>${icon}${esc(it.label)}</b>${bits ? `<span>${esc(bits)}</span>` : ''}</div>
    <button type="button" class="btn red" data-native="${esc(it.key)}">${ICON.down}ডাউনলোড</button>
    <div class="prog" hidden><div class="bar"><i></i></div><small></small></div>
  </li>`;
  }
  return `<li class="item">
    <div class="meta"><b>${icon}${esc(it.label)}</b>${bits ? `<span>${esc(bits)}</span>` : ''}</div>
    <a class="btn red dl" href="${esc(it.url)}" rel="noopener">${ICON.down}ডাউনলোড</a>
    ${it.direct ? `<a class="alt" href="${esc(it.direct)}" target="_blank" rel="noreferrer noopener">না নামলে বিকল্প লিংক</a>` : ''}
  </li>`;
}

function convertRow(src, idx) {
  const fromAudio = src.kind === 'audio';
  return `<li class="item conv" data-conv="${idx}">
    <div class="meta"><b>${ICON.audio}${fromAudio ? 'MP3 বানিয়ে সেভ' : 'ভিডিওর অডিও MP3'}</b>
      <span>${fromAudio ? `${esc(src.ext.toUpperCase())} থেকে MP3, ১৯২ kbps` : 'ভিডিও থেকে শুধু শব্দ আলাদা করে MP3, ১৯২ kbps'} · আপনার ফোনেই বানানো হবে</span></div>
    <button type="button" class="btn red" data-convert="${idx}">${ICON.down}MP3</button>
    <div class="prog" hidden><div class="bar"><i></i></div><small></small></div>
  </li>`;
}

function renderResult() {
  const r = state.last?.data;
  if (!r) return;
  const order = state.mode === 'audio' ? { audio: 0, video: 1, image: 2 } : { video: 0, image: 1, audio: 2 };
  const items = r.items.map((it, i) => ({ ...it, i })).sort((a, b) => order[a.kind] - order[b.kind] || a.i - b.i);
  const rows = items.map(itemRow);
  const src = convertSource(r.items);
  if (src) {
    const row = convertRow(src, r.items.indexOf(src));
    const hasMp3 = r.items.some((it) => it.kind === 'audio' && it.ext === 'mp3');
    if (state.mode !== 'audio') rows.push(row);
    else if (!hasMp3) rows.unshift(row);
    else rows.splice(items.filter((it) => it.kind === 'audio').length, 0, row);
  }
  const tags = [
    `<b>${esc(NAMES[r.platform] ?? r.platform)}</b>`,
    r.author ? esc(r.author) : '',
    r.duration ? fmtDur(r.duration) : '',
    r.engine === 'cobalt' ? 'Cobalt' : '',
  ].filter(Boolean);
  const pname = esc(NAMES[r.platform] ?? '');
  const thumb = r.thumb
    ? `<img src="${esc(r.thumb)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.parentNode.classList.add('fail');this.remove()">`
    : '';
  out.innerHTML = `<div class="card">
    <div class="head">
      <div class="thumb${thumb ? '' : ' fail'}" data-name="${pname}">${thumb}</div>
      <div><h3>${esc(r.title || 'নাম নেই')}</h3><div class="tags">${tags.map((t) => `<span>${t}</span>`).join('')}</div></div>
    </div>
    <ul class="list">${rows.join('')}</ul>
    ${r.note ? `<p class="note">${esc(r.note)}</p>` : ''}
  </div>`;
}

// ------------------------------------------------------------------ MP3 in the browser (ffmpeg.wasm)

async function fetchBytes(url, onProgress, size) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = size || Number(res.headers.get('content-length')) || 0;
  if (!res.body) {
    const b = new Uint8Array(await res.arrayBuffer());
    onProgress?.(b.length, total);
    return b;
  }
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(got, total);
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return bytes;
}

async function toBlobURL(url, type, onProgress, size) {
  const bytes = await fetchBytes(url, onProgress, size);
  return URL.createObjectURL(new Blob([bytes], { type }));
}

let ffPromise = null;
function getFFmpeg(onProgress) {
  if (!ffPromise) {
    ffPromise = (async () => {
      const { FFmpeg } = await import('./vendor/ffmpeg/index.js');
      const ff = new FFmpeg();
      const coreURL = await toBlobURL(`${CORE}/ffmpeg-core.js`, 'text/javascript');
      const wasmURL = await toBlobURL(`${CORE}/ffmpeg-core.wasm`, 'application/wasm', onProgress, WASM_SIZE);
      await ff.load({ coreURL, wasmURL });
      return ff;
    })();
    ffPromise.catch(() => (ffPromise = null));
  }
  return ffPromise;
}

async function saveBlob(blob, name) {
  if (inApp) {
    const b64 = await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.readAsDataURL(blob);
    });
    await callNative({ cmd: 'save', name, mime: blob.type, b64 });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

async function convert(idx, btn) {
  const r = state.last?.data;
  const src = r?.items[idx];
  if (!src || state.converting) {
    if (state.converting) toast('আগের MP3 বানানো শেষ হোক, তারপর আবার চাপুন।');
    return;
  }
  const row = btn.closest('.item');
  const prog = $('.prog', row);
  const bar = $('.bar', prog);
  const fill = $('i', bar);
  const label = $('small', prog);
  const set = (pct, text) => {
    bar.classList.toggle('wait', pct == null);
    if (pct != null) fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
    label.textContent = text;
  };
  state.converting = true;
  btn.disabled = true;
  prog.hidden = false;
  try {
    set(0, 'ফাইল আনা হচ্ছে…');
    const bytes = await fetchBytes(src.url, (got, total) =>
      set(total ? (got / total) * 100 : null, `ফাইল আনা হচ্ছে… ${fmtSize(got)}${total ? ` / ${fmtSize(total)}` : ''}`)
    );
    if (bytes.length < 1024) throw new Error('empty');

    set(null, 'কনভার্টার চালু হচ্ছে… (শুধু প্রথমবার, প্রায় ৭ MB ডাটা লাগে)');
    const ff = await getFFmpeg((got, total) => {
      const pct = Math.min(100, Math.round((got / total) * 100));
      set(pct, `কনভার্টার লোড হচ্ছে… ${bn(pct)}% (শুধু প্রথমবার, প্রায় ৭ MB ডাটা)`);
    });

    const inName = `in.${src.ext || 'mp4'}`;
    const onProg = ({ progress }) => {
      if (progress >= 0 && progress <= 1) set(progress * 100, `MP3 বানানো হচ্ছে… ${bn(Math.round(progress * 100))}%`);
    };
    set(null, 'MP3 বানানো হচ্ছে…');
    ff.on('progress', onProg);
    await ff.writeFile(inName, bytes);
    const code = await ff.exec([
      '-i', inName, '-vn', '-map', '0:a:0?', '-c:a', 'libmp3lame', '-b:a', '192k',
      '-metadata', `title=${(r.title || '').slice(0, 120)}`, '-id3v2_version', '3', 'out.mp3',
    ]);
    ff.off('progress', onProg);
    let mp3 = null;
    try {
      mp3 = await ff.readFile('out.mp3');
    } catch {
      mp3 = null;
    }
    await ff.deleteFile(inName).catch(() => {});
    await ff.deleteFile('out.mp3').catch(() => {});
    if (code !== 0 || !mp3 || mp3.length < 1024) throw new Error('noaudio');

    const base = r.title || 'jhotpot';
    const name = `${base.replace(/[^\p{L}\p{N}\p{M} ._()-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) || 'jhotpot'}.mp3`;
    await saveBlob(new Blob([mp3], { type: 'audio/mpeg' }), name);
    set(100, `MP3 সেভ হয়েছে (${fmtSize(mp3.length)})। ফোনের Downloads-এ দেখুন।`);
  } catch (e) {
    console.error(e);
    set(0, e.message === 'noaudio' ? 'এই ভিডিওতে কোনো শব্দ পাওয়া যায়নি।' : 'MP3 বানানো যায়নি। আবার চেষ্টা করুন, না হলে ভিডিওটি ডাউনলোড করে নিন।');
    bar.classList.remove('wait');
  } finally {
    state.converting = false;
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ history

function addHistory(link, d) {
  const list = read(localStorage, HKEY, []).filter((x) => x.url !== link);
  list.unshift({ url: link, title: d.title, p: d.platform, t: Date.now() });
  write(localStorage, HKEY, list.slice(0, 12));
  renderHistory();
}

function renderHistory() {
  const list = read(localStorage, HKEY, []);
  $('#hist').hidden = !list.length;
  $('#histList').innerHTML = list
    .map((x, i) => `<li><button type="button" data-h="${i}"><b>${esc(NAMES[x.p] ?? '')}</b><span>${esc(x.title || x.url)}</span></button></li>`)
    .join('');
}

// ------------------------------------------------------------------ events

form.addEventListener('submit', (e) => {
  e.preventDefault();
  search();
});

input.addEventListener('input', onInput);
input.addEventListener('paste', () =>
  setTimeout(() => {
    onInput();
    const link = extractUrl(input.value);
    if (link && detect(link)) search();
  }, 0)
);

$('#clear').addEventListener('click', () => {
  input.value = '';
  onInput();
  input.focus();
});

$('#paste').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    const link = extractUrl(text) ?? text.trim();
    if (!link) {
      toast('ক্লিপবোর্ডে কোনো লিংক নেই। আগে ভিডিওর লিংক কপি করুন।');
      return;
    }
    input.value = link;
    onInput();
    if (detect(link)) search();
  } catch {
    input.focus();
    toast('বক্সে লম্বা চাপ দিয়ে Paste করুন।');
  }
});

form.addEventListener('change', (e) => {
  if (e.target.name === 'mode') {
    state.mode = e.target.value;
    updateQuality();
    if (state.last && !state.busy) state.engine === 'cobalt' ? search() : renderResult();
  }
  if (e.target.id === 'q') {
    state.q = e.target.value;
    if (state.last && state.engine === 'cobalt' && !state.busy) search();
  }
});

out.addEventListener('click', (e) => {
  const nat = e.target.closest('[data-native]');
  if (nat) {
    nativeDownload(nat.dataset.native, nat);
    return;
  }
  const conv = e.target.closest('[data-convert]');
  if (conv) {
    convert(Number(conv.dataset.convert), conv);
    return;
  }
  if (e.target.closest('[data-retry]')) {
    search();
    return;
  }
  if (e.target.closest('a.dl')) toast('ডাউনলোড শুরু হচ্ছে… ফোনের নোটিফিকেশন বা Downloads দেখুন।');
});

$('#histList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-h]');
  if (!b) return;
  const x = read(localStorage, HKEY, [])[Number(b.dataset.h)];
  if (!x) return;
  input.value = x.url;
  onInput();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  search();
});

$('#clearHist').addEventListener('click', () => {
  try {
    localStorage.removeItem(HKEY);
  } catch {
    // ignore
  }
  renderHistory();
});

// install as an app
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('#install').hidden = false;
  $('#otherHint').hidden = true;
});
$('#install').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice.catch(() => null);
  installEvent = null;
  $('#install').hidden = true;
});
window.addEventListener('appinstalled', () => toast('ঝটপট ইনস্টল হয়েছে। হোম স্ক্রিনে দেখুন।'));
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
if (inApp) {
  $('.install').hidden = true;
  $('#ytstar').remove();
  $('#ytnote').remove();
} else if (isAndroid) {
  $('#apk').hidden = false;
}
if (standalone || inApp) $('.install').hidden = true;
else if (/iphone|ipad|ipod/i.test(navigator.userAgent)) {
  $('#iosHint').hidden = false;
  $('#otherHint').hidden = true;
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
  // Came back from an intent link because NewPipe is not installed.
  showNewPipeInstall(params.get('yt'));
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
