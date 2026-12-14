# ঝটপট — ভিডিও আর অডিও ডাউনলোডার

TikTok, Facebook, Instagram, YouTube আর X (Twitter)-এর ভিডিও বা অডিও (MP3) ডাউনলোড করার মোবাইল-ফ্রেন্ডলি অ্যাপ। ফোনে অ্যাপ হিসেবে ইনস্টল করা যায়। Android-এ ইনস্টলের পর অন্য অ্যাপের **Share** মেনু থেকেই সরাসরি লিংক পাঠানো যায়।

**লাইভ অ্যাপ:** https://minhaj1324.github.io/jhotpot-downloade/

## কী কী করা যায়

- **ভিডিও ডাউনলোড**: যেখানে পাওয়া যায় HD সহ সব কোয়ালিটি। TikTok ভিডিও ওয়াটারমার্ক ছাড়া।
- **অডিও (MP3)**: TikTok-এর সাউন্ড সরাসরি MP3। অন্য যেকোনো ভিডিও থেকে ফোনের ব্রাউজারেই MP3 বানানো যায় (ffmpeg.wasm দিয়ে, ১৯২ kbps)।
- **ছবির পোস্ট**: TikTok স্লাইডশো, Instagram কারোসেল, X-এর ছবি।
- আগের লিংকের তালিকা, Share মেনু থেকে খোলা, একবার খোলার পর অফলাইনেও অ্যাপ খোলে।

## কোন সাইট কীভাবে চলে

| সাইট | ফ্রি ইঞ্জিনে | Cobalt যোগ করলে |
| --- | --- | --- |
| TikTok | চলে (ভিডিও, সাউন্ড, ছবি) | চলে |
| Facebook | পাবলিক ভিডিও ও রিল চলে | চলে |
| Instagram | পাবলিক পোস্ট ও রিল চলে; মাঝে মাঝে Instagram কিছুক্ষণ আটকে দিতে পারে | চলে |
| X (Twitter) | চলে (সব কোয়ালিটি, ছবি) | চলে |
| YouTube | সার্ভার থেকে চলে না (YouTube ক্লাউড সার্ভার আটকে দেয়)। Android-এ লিংক দিলে ঝটপট নিজে থেকেই সেটা ফ্রি [NewPipe](https://newpipe.net) অ্যাপে খুলে দেয়, ডাউনলোড হয় সেখান থেকে। NewPipe না থাকলে ইনস্টলের নিয়ম দেখায় | HD সহ চলে |

<a id="youtube"></a>

## YouTube চালু করা (নিজের Cobalt সার্ভার)

YouTube Supabase-এর মতো ক্লাউড সার্ভার থেকে ডাউনলোড আটকে দেয়। তাই YouTube-এর জন্য নিজের একটা [Cobalt](https://github.com/imputnet/cobalt) সার্ভার লাগবে। Cobalt একটা ওপেন-সোর্স ডাউনলোডার। একবার যোগ করলে পাঁচটা সাইটই আগে Cobalt দিয়ে চেষ্টা হবে, YouTube HD সহ। Cobalt কাজ না করলে অ্যাপ নিজে থেকেই ফ্রি ইঞ্জিনে চলে যায়।

1. **সার্ভার বসান।** সবচেয়ে সহজ উপায় [Railway](https://railway.com)। Templates-এ "cobalt" লিখে খুঁজুন, আর এমন টেমপ্লেট বেছে নিন যেটায় API key আর YouTube-এর poToken সার্ভিস আছে। Railway-র Hobby প্ল্যানে মাসে প্রায় ৫ ডলার লাগে। নিজের VPS থাকলে Docker দিয়েও চালানো যায়: [run an instance](https://github.com/imputnet/cobalt/blob/main/docs/run-an-instance.md)।
2. **দুটো জিনিস নিন:** সার্ভারের ঠিকানা (যেমন `https://cobalt-xxxx.up.railway.app`) আর API key।
3. **Supabase-এ বসান:** Supabase ড্যাশবোর্ড → প্রজেক্ট **jhotpot-downloader** → Edge Functions → **Secrets**-এ এই দুটো যোগ করুন:
   - `COBALT_API_URL` = সার্ভারের ঠিকানা
   - `COBALT_API_KEY` = API key
4. **ব্যস।** নতুন করে কিছু ডিপ্লয় করতে হবে না। অ্যাপের নিচে "ইঞ্জিন: Cobalt" দেখাবে, YouTube-এর পাশের তারকা চিহ্ন চলে যাবে, আর ভিডিও মোডে কোয়ালিটি বাছার অপশন আসবে।

## ভেতরে কী আছে

| ফাইল | কাজ |
| --- | --- |
| `index.html`, `app.js` | অ্যাপ (GitHub Pages থেকে চলে) |
| `sw.js`, `manifest.webmanifest`, `icons/` | ফোনে ইনস্টল, Share মেনু, অফলাইনে খোলা |
| `vendor/ffmpeg/` | [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (MIT): ব্রাউজারে MP3 বানায়। মূল কনভার্টার (প্রায় ৭ MB ডাটা) প্রথমবার MP3 বানানোর সময় jsDelivr থেকে আসে, তারপর ফোনে জমা থাকে |
| `supabase/functions/grab/index.ts` | Supabase Edge Function: লিংক থেকে ফাইল খোঁজে, আর ফাইলগুলো সাইন করা (signed) লিংকে ডাউনলোড করায় |
| `supabase/migrations/` | ডাউনলোডের লগ টেবিল (`downloads`, RLS চালু) |

- Supabase প্রজেক্ট: `jhotpot-downloader` (Singapore), Edge Function: `https://bergczezxoimdlqnbwja.supabase.co/functions/v1/grab`
- অ্যাপ শুধু `https://minhaj1324.github.io` থেকে এই ফাংশন ব্যবহার করতে পারে। অন্য ডোমেইনে বসাতে চাইলে Edge Function Secrets-এ `ALLOWED_ORIGINS` যোগ করুন (কমা দিয়ে আলাদা করে)।

### API

```
GET /functions/v1/grab?url=<লিংক>&mode=video|audio&q=max|1080|720|480|360
GET /functions/v1/grab?action=status
```

## সীমা

- Supabase ফ্রি প্ল্যানে মাসে প্রায় ৫ GB ডাউনলোড ট্রাফিক চলে। এর বেশি ব্যবহার হলে Cobalt যোগ করুন, তখন ফাইল Cobalt সার্ভার দিয়ে আসবে।
- ফ্রি প্ল্যানে একটা ফাইল নামাতে সর্বোচ্চ ১৫০ সেকেন্ড সময় পাওয়া যায়, তাই খুব বড় ফাইল মাঝপথে কেটে যেতে পারে। তখন "না নামলে বিকল্প লিংক" ব্যবহার করুন।
- শুধু পাবলিক পোস্ট। প্রাইভেট বা লগইন লাগে এমন পোস্ট ডাউনলোড হয় না।

## সার্ভার যেন বন্ধ না হয় (Keep Supabase awake)

Supabase-এর ফ্রি প্রজেক্টে ৭ দিন যথেষ্ট ব্যবহার না হলে প্রজেক্ট পজ হয়ে যায়। এটা আটকাতে `.github/workflows/keepalive.yml` দিনে তিনবার (ঢাকা সময় সকাল ৭:১৭, বিকেল ৩:১৭, রাত ১১:১৭) সার্ভারে আসল রিকোয়েস্ট পাঠায়, যেটা ডাটাবেসও পড়ে। তাই কেউ অ্যাপ ব্যবহার না করলেও প্রজেক্ট জেগে থাকে।

- চলছে কিনা দেখতে: GitHub রিপো → **Actions** → **Keep Supabase awake**। সবুজ টিক মানে ঠিক আছে।
- নিজে একবার চালাতে চাইলে: ওই পেজে **Run workflow** চাপুন।
- GitHub ৬০ দিন কোনো কমিট না দেখলে নির্ধারিত কাজ বন্ধ করে দেয়। এই workflow প্রতিবার নিজেকে আবার চালু করে রাখে।
- তবুও কোনোভাবে প্রজেক্ট পজ হয়ে গেলে: পজ হওয়ার প্রায় এক সপ্তাহ আগে Supabase ইমেইলে সতর্ক করে। পজ হলে ৯০ দিনের মধ্যে Supabase ড্যাশবোর্ডে প্রজেক্ট খুলে **Resume project** চাপলেই সব ডেটা সহ আবার চালু হয়।
- একদম নিশ্চিন্ত থাকার অফিসিয়াল উপায় Supabase Pro প্ল্যান। পেইড প্রজেক্ট কখনো পজ হয় না।

## দায়িত্ব

শুধু নিজের বা অনুমতি আছে এমন কনটেন্ট ডাউনলোড করুন, আর প্রতিটা প্ল্যাটফর্মের নিয়ম মেনে চলুন। অন্যের ভিডিও আবার আপলোড করার আগে মালিকের অনুমতি নিন।

---

**English summary.** Jhotpot is a mobile-first PWA (GitHub Pages) plus a Supabase Edge Function that resolves TikTok, Facebook, Instagram and X links into downloadable files, streams them back as signed attachment downloads, and converts any video to MP3 in the browser with ffmpeg.wasm. YouTube needs a self-hosted Cobalt instance: set the `COBALT_API_URL` and `COBALT_API_KEY` Edge Function secrets and the function uses Cobalt first for every site.
