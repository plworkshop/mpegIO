// Builds the how-to guide pages (site/<slug>/index.html) and site/sitemap.xml from the data
// below, so every guide shares one layout, one nav and the same structured data.
// Usage: node scripts/build-guides.mjs   (edit the data here, not the generated HTML)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const site = fileURLToPath(new URL("../site/", import.meta.url));
const ORIGIN = "https://mpegio.com";
const DOWNLOAD = "https://github.com/plworkshop/mpegIO/releases/latest";
const REPO = "https://github.com/plworkshop/mpegIO";
const VERSION = "0.1.0";
const FILES = `${REPO}/releases/download/v${VERSION}/mpegIO_${VERSION}`;
const EXE = `${FILES}_x64-setup.exe`;
const DMG = `${FILES}_aarch64.dmg`;

const guides = [
  {
    slug: "heic-to-jpg",
    nav: "HEIC to JPG",
    title: "Convert HEIC to JPG on Windows, offline",
    description: "Convert iPhone HEIC photos to JPG on Windows, a whole folder at a time. Offline and open source: no upload, no watermark, no account.",
    h1: "HEIC to JPG on Windows, without uploading a single photo.",
    lead: "iPhone photos arrive as HEIC, and plenty of apps and websites still won’t open them. mpegIO converts whole folders of HEIC to JPG right on your PC: no upload, no watermark, no account.",
    shot: { src: "/media/demo.webp", w: 1600, h: 1000, alt: "Files dropped into mpegIO, a format picked, converted, then shown in the folder", caption: "Drop files, pick a format, convert." },
    steps: [
      "<b>Download and install mpegIO.</b>",
      "<b>Drop your HEIC photos</b> into the window, or a whole folder at once.",
      "<b>Pick JPG</b> and a quality: High, Balanced or Small.",
      "<b>Convert.</b> The JPGs appear next to the originals; nothing is overwritten.",
    ],
    cli: [
      ["every HEIC in a folder → JPG", "mpegio convert ./iphone-photos --to jpg"],
      ["smaller files for email, into their own folder", "mpegio convert IMG_0042.heic --to jpg --quality small --out ./for-email"],
    ],
    why: [
      "Works offline: your photos never leave the computer.",
      "Location data is removed from exports by default, handy before you share.",
      "Hundreds of photos in one go, and it never overwrites a file.",
      "Also converts to WebP, AVIF and PNG, and from camera RAW (DNG, CR3, NEF, ARW…).",
    ],
    faq: [
      ["Do I need the HEIF extension from the Microsoft Store?", "No. mpegIO reads HEIC itself, so there are no extra codecs to install."],
      ["Do the photos keep their resolution?", "Yes. Photos keep their full size unless you pick a crop preset, such as one for Instagram."],
      ["Can I convert HEIC to PNG, WebP or AVIF instead?", "Yes. Pick the format you need in the same list: PNG for lossless, WebP or AVIF for smaller files."],
    ],
  },
  {
    slug: "compress-video",
    nav: "Compress video",
    title: "Compress video on Windows without a watermark",
    description: "Make a video smaller on Windows: re-encode to HEVC, lower the resolution or trim it. Offline and open source: no upload, no size limit, no watermark.",
    h1: "Compress a video on Windows, with no watermark.",
    lead: "Too big for email, Telegram or WhatsApp? mpegIO shrinks videos on your own PC: re-encode to HEVC, lower the resolution or cut the parts you don’t need. No upload, no size limit.",
    shot: { src: "/media/video.webp", w: 2560, h: 1600, alt: "The mpegIO video editor with a clip on the timeline", caption: "Trim in the video editor, then export a smaller file." },
    steps: [
      "<b>Download and install mpegIO.</b>",
      "<b>Drop the video</b> into the window. Several at once works too.",
      "<b>Pick MP4 (HEVC)</b>, about half the size of regular MP4, or <b>MP4 at 720p</b> for the smallest file that still plays everywhere.",
      "<b>Convert.</b> Encoding runs on your NVIDIA, Intel or AMD graphics card when there is one.",
    ],
    cli: [
      ["half the size at the same resolution", "mpegio convert holiday.mov --to mp4-hevc"],
      ["a whole folder at 720p", "mpegio convert ./clips --to mp4 --quality 720p"],
      ["keep only the part you need", "mpegio convert talk.mp4 --to mp4 --trim 1:00-3:30"],
    ],
    why: [
      "No upload and no file size limit: only your disk sets the limit.",
      "No watermark on the result, ever.",
      "GPU encoding on NVIDIA, Intel and AMD, with an automatic CPU fallback.",
      "Batches of files, and it never overwrites the original.",
    ],
    faq: [
      ["HEVC or H.264: which should I pick?", "HEVC files are about half the size and play on modern phones, Macs and Windows 11. If an older device or app won’t play the result, pick MP4 (H.264) at 720p instead."],
      ["Is there a file size limit?", "No. Everything runs on your computer, so a 20 GB video is fine."],
      ["Does the video get uploaded?", "No. mpegIO works offline; the video never leaves your PC."],
    ],
  },
  {
    slug: "video-to-gif",
    nav: "Video to GIF",
    title: "Convert video to GIF on Windows, offline",
    description: "Turn an MP4, MOV or WebM clip into a looping GIF on Windows. Trim to the moment, pick 480p or 320p. Offline and open source, no watermark.",
    h1: "Turn a video into a GIF on Windows.",
    lead: "Pick the moment, drop the clip, get a looping GIF. mpegIO makes GIFs from MP4, MOV, WebM and more, offline and with no watermark.",
    shot: { src: "/media/convert.webp", w: 2560, h: 1600, alt: "mpegIO format list for two videos: MP4, WebM, MOV and GIF", caption: "GIF sits right in the format list." },
    steps: [
      "<b>Download and install mpegIO.</b>",
      "<b>Drop the video</b> into the window. To keep only a moment, open it in the video editor and trim it first.",
      "<b>Pick GIF</b> and a size: 480p, or 320p for chats and smaller files.",
      "<b>Convert.</b> The GIF loops forever and lands next to the original.",
    ],
    cli: [
      ["four seconds of a clip → GIF", "mpegio convert clip.mp4 --to gif --trim 0:03-0:07"],
      ["smaller, and a bit faster", "mpegio convert clip.mp4 --to gif --quality 320p --speed 1.5"],
    ],
    why: [
      "Works with MP4, MOV, MKV, WebM, AVI and other video formats.",
      "Trim, speed up or crop before you export.",
      "No watermark, no upload, no account.",
    ],
    faq: [
      ["How big will the GIF be?", "GIFs grow fast with length and size. Keep it under about 10 seconds and use 320p for chats; 480p looks sharper on the web."],
      ["Is there something smaller than GIF?", "Yes. If the site accepts video, a short MP4 or WebM looks better and is many times smaller. mpegIO converts to both."],
      ["Does the GIF loop?", "Yes, GIFs from mpegIO loop forever."],
    ],
  },
  {
    slug: "normalize-audio",
    nav: "Normalize audio",
    title: "Normalize audio to −14 LUFS on Windows",
    description: "Even out loudness of podcasts, voice-overs and videos to −14 LUFS, the level YouTube, Spotify and TikTok play at. Offline, open source, on Windows.",
    h1: "Normalize audio to −14 LUFS on Windows.",
    lead: "Too quiet next to everything else, or too loud? mpegIO evens out the loudness of audio and video to −14 LUFS, the level YouTube, Spotify and TikTok play at, without clipping. On your PC, offline.",
    terminalFirst: true,
    steps: [
      "<b>Download and install mpegIO.</b>",
      "<b>Open the file in the editor:</b> audio or video, it works for both.",
      "<b>Under Loudness, switch on “Even out loudness”.</b> The final mix is brought to −14 LUFS on export.",
      "<b>Export.</b> The new file is saved next to the original; nothing is overwritten.",
    ],
    cli: [
      ["a recording → MP3 at −14 LUFS", "mpegio convert episode.wav --to mp3 --normalize"],
      ["the sound of a video, picture untouched", "mpegio convert talk.mp4 --to mp4 --normalize"],
      ["a whole folder of interviews", "mpegio convert ./interviews --to wav --normalize"],
    ],
    why: [
      "−14 LUFS with no clipping, the target most streaming platforms use.",
      "Works on audio (MP3, WAV, AAC, FLAC, OGG, Opus, AIFF) and on the sound of videos.",
      "Voice clean-up and noise reduction sit in the same editor.",
    ],
    faq: [
      ["What is LUFS?", "LUFS measures loudness the way people hear it, not just peak level. Streaming services turn tracks up or down to about −14 LUFS, so mixing to that level keeps your audio sounding as intended."],
      ["Does it work for video?", "Yes. mpegIO normalises the sound of a video and leaves the picture as it is."],
      ["Will it clip or distort?", "No. Loudness is brought to −14 LUFS without clipping the peaks."],
    ],
  },
  {
    slug: "crop-for-instagram",
    nav: "Crop for Instagram",
    title: "Crop photos and videos for Instagram, offline",
    description: "Crop photos and videos to exact Instagram sizes on Windows: 4:5 1080×1350, square, 3:4, landscape and Story or Reel 9:16. Offline, open source.",
    h1: "Crop photos and videos for Instagram, offline.",
    lead: "Portrait 4:5, square, 3:4, landscape or a 9:16 Story: one click, exact sizes, right on your PC. Then straighten, fix the light and export, with no watermark.",
    shot: { src: "/media/photo.webp", w: 2560, h: 1600, alt: "Cropping a photo of Bergen for an Instagram post in the mpegIO photo editor", caption: "The photo editor with an Instagram crop." },
    table: {
      caption: "Instagram presets in mpegIO",
      head: ["Preset", "Shape", "Size"],
      rows: [
        ["Post · Portrait", "4:5", "1080 × 1350"],
        ["Post · 3:4", "3:4", "1080 × 1440"],
        ["Post · Square", "1:1", "1080 × 1080"],
        ["Post · Landscape", "1.91:1", "1080 × 566"],
        ["Story · Reel", "9:16", "1080 × 1920"],
      ],
    },
    steps: [
      "<b>Download and install mpegIO.</b>",
      "<b>Drop a photo or video</b> and open it in the editor.",
      "<b>Pick an Instagram preset</b> and drag the frame to what matters.",
      "<b>Export.</b> The result has the exact size Instagram expects.",
    ],
    cli: [
      ["a folder of photos → 4:5 posts", "mpegio convert ./photos --to jpg --preset instagram/post-portrait"],
      ["a video → Story / Reel", "mpegio convert clip.mp4 --to mp4 --preset instagram/story"],
    ],
    why: [
      "Exact sizes for Instagram, and also X, TikTok, YouTube, LinkedIn, Facebook, Pinterest, Reddit and Discord.",
      "Straighten, light, colour, curves and film grain in the same editor.",
      "Location data is removed from exports by default.",
    ],
    faq: [
      ["Which size is best for the Instagram feed?", "Portrait 4:5 (1080 × 1350) takes the most space in the feed. Use 9:16 (1080 × 1920) for Stories and Reels."],
      ["Does it upscale small photos?", "No. Presets crop to the right shape and scale down to the size, never up, so small photos don’t get blurry."],
      ["Can I crop several photos at once?", "Yes. From the command line, a preset applies a centred crop to a whole folder."],
    ],
  },
];

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const strip = (s) => s.replace(/<[^>]+>/g, "");
const brandMark = readFileSync(site + "index.html", "utf8").match(/<svg class="brand-mark"[\s\S]*?<\/svg>/)[0];
const ghMark = readFileSync(site + "index.html", "utf8").match(/<a class="gh-link[\s\S]*?(<svg[\s\S]*?<\/svg>)/)[1];

function terminal(g) {
  const lines = g.cli.flatMap(([comment, cmd], i) => [
    `<span class="line"><span class="c"># ${esc(comment)}</span></span>`,
    `<span class="line"><span class="p">❯</span> <span class="cmd">${esc(cmd)}</span></span>`,
    ...(i < g.cli.length - 1 ? [`<span class="line"> </span>`] : []),
  ]);
  return `<div class="terminal" aria-label="Command line examples">
          <div class="window-bar" aria-hidden="true"><span class="dots"><i></i><i></i><i></i></span><span class="title">Terminal</span></div>
          <pre><code>${lines.join("\n")}</code></pre>
        </div>`;
}

function page(g) {
  const url = `${ORIGIN}/${g.slug}/`;
  const others = guides.filter((o) => o !== g);
  const ld = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "HowTo",
        name: g.title,
        description: g.description,
        tool: [{ "@type": "HowToTool", name: "mpegIO" }],
        step: g.steps.map((s, i) => ({ "@type": "HowToStep", position: i + 1, text: strip(s) })),
      },
      {
        "@type": "FAQPage",
        mainEntity: g.faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "mpegIO", item: `${ORIGIN}/` },
          { "@type": "ListItem", position: 2, name: g.nav, item: url },
        ],
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${ORIGIN}/#app`,
        name: "mpegIO",
        applicationCategory: "MultimediaApplication",
        operatingSystem: "Windows 11 (x64), macOS (Apple Silicon)",
        softwareVersion: VERSION,
        downloadUrl: DOWNLOAD,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      },
    ],
  };
  const shot = g.shot
    ? `<figure class="guide-shot">
        <img src="${g.shot.src}" width="${g.shot.w}" height="${g.shot.h}" alt="${esc(g.shot.alt)}" fetchpriority="high">
        <figcaption>${esc(g.shot.caption)}</figcaption>
      </figure>`
    : "";
  const table = g.table
    ? `
      <section>
        <h2>Instagram sizes</h2>
        <div class="table-wrap"><table>
          <caption>${esc(g.table.caption)}</caption>
          <thead><tr>${g.table.head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
          <tbody>${g.table.rows.map((r) => `<tr><th scope="row">${r[0]}</th><td>${r[1]}</td><td>${r[2]}</td></tr>`).join("")}</tbody>
        </table></div>
      </section>`
    : "";

  return `<!doctype html>
<!-- Generated by scripts/build-guides.mjs: edit the data there, then run it again. -->
<html lang="en" data-repo="plworkshop/mpegIO">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(g.title)} — mpegIO</title>
  <meta name="description" content="${esc(g.description)}">
  <meta name="robots" content="index, follow, max-image-preview:large">
  <link rel="canonical" href="${url}">
  <meta property="og:type" content="article">
  <meta property="og:url" content="${url}">
  <meta property="og:site_name" content="mpegIO">
  <meta property="og:title" content="${esc(g.title)}">
  <meta property="og:description" content="${esc(g.description)}">
  <meta property="og:image" content="${ORIGIN}/media/og.jpg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${ORIGIN}/media/og.jpg">
  <meta name="theme-color" content="#0a0a0b">
  <link rel="icon" href="/media/favicon.png">
  <link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/style.css">
  <script>
    // Before first paint: "js", and data-os="mac" on a Mac so the Mac download shows with no flash.
    (function (d, n) {
      d.classList.add("js");
      var p = (n.userAgentData && n.userAgentData.platform) || n.platform || "";
      var mac = /mac/i.test(p) || /Macintosh|Mac OS X/.test(n.userAgent);
      if (mac && !(n.maxTouchPoints > 1)) d.dataset.os = "mac";
    })(document.documentElement, navigator);
  </script>
  <script type="application/ld+json">
${JSON.stringify(ld, null, 2)}
  </script>
</head>
<body>
  <header class="nav">
    <div class="nav-inner">
      <nav aria-label="Main">
        <a href="/#features">Features</a>
        <a href="/#formats">Formats</a>
        <a href="/#cli">CLI</a>
        <a href="/#faq">FAQ</a>
      </nav>
      <a class="brand" href="/" aria-label="mpegIO home">${brandMark}<span>mpeg<em>IO</em></span></a>
      <div class="nav-right">
        <a class="gh-link js-repo" data-path="" href="${REPO}" title="mpegIO on GitHub">
          ${ghMark}
          <span>GitHub</span>
        </a>
        <a class="button small primary js-download" href="${EXE}">Download</a>
      </div>
    </div>
  </header>

  <main>
    <article>
      <header class="guide-head rails">
        <ol class="crumbs" aria-label="Breadcrumb">
          <li><a href="/">mpegIO</a></li>
          <li>Guides</li>
          <li aria-current="page">${esc(g.nav)}</li>
        </ol>
        <h1>${esc(g.h1)}</h1>
        <p class="lead">${esc(g.lead)}</p>
        <div class="cta">
          <div class="split js-split">
            <div class="button primary split-pill">
              <a class="split-main js-download" href="${EXE}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0-5-5m5 5 5-5M4 21h16"/></svg>
                <span class="only-win">Download for Windows</span><span class="only-mac">Download for macOS</span>
              </a>
              <button class="split-toggle" type="button" aria-expanded="false" aria-controls="dl-guide" aria-label="Choose another system">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 9 7 7 7-7"/></svg>
              </button>
            </div>
            <ul class="split-menu" id="dl-guide">
              <li><a class="js-dl-mac" href="${DMG}"><b>macOS (Apple silicon)</b><span>Requires macOS 12 or later</span></a></li>
              <li><a class="js-dl-win" href="${EXE}"><b>Windows (64-bit)</b><span>Requires Windows 11</span></a></li>
            </ul>
          </div>
          <a class="button ghost" href="/#features">See all features</a>
        </div>
        <p class="meta"><span class="js-version">v${VERSION}</span> · Windows 11 · macOS 12+ (Apple silicon) · open source · built on FFmpeg</p>
        ${g.terminalFirst ? `<div class="guide-shot">${terminal(g)}</div>` : shot}
      </header>

      <div class="guide-body rails">
        <section>
          <h2>How to do it</h2>
          <ol class="steps">
            ${g.steps.map((s) => `<li>${s}</li>`).join("\n            ")}
          </ol>
        </section>
${table}
        ${g.terminalFirst ? "" : `<section>
          <h2>From the command line</h2>
          <p>The installer adds <code>mpegio</code> to your PATH. The same engine, for scripts and AI agents (<a href="${REPO}/blob/main/docs/cli.md">CLI guide</a>).</p>
          <div class="guide-term">${terminal(g)}</div>
        </section>`}
        <section>
          <h2>Why mpegIO</h2>
          <ul class="checks">
            ${g.why.map((w) => `<li>${esc(w)}</li>`).join("\n            ")}
          </ul>
        </section>

        <section>
          <h2>Questions</h2>
          <div class="faq-list">
            ${g.faq.map(([q, a]) => `<details>
              <summary>${esc(q)}</summary>
              <p>${esc(a)}</p>
            </details>`).join("\n            ")}
          </div>
        </section>

        <section>
          <h2>More guides</h2>
          <nav class="more" aria-label="More guides">
            ${others.map((o) => `<a href="/${o.slug}/">${esc(o.nav)}</a>`).join("\n            ")}
          </nav>
        </section>
      </div>
    </article>
  </main>

  <footer class="rails">
    <div class="foot-brand">
      <a class="brand" href="/" aria-label="mpegIO home">${brandMark}<span>mpeg<em>IO</em></span></a>
      <p>GPL-3.0-or-later · built on <a href="https://ffmpeg.org">FFmpeg</a></p>
    </div>
    <div class="foot-links">
      <div><h4>Guides</h4>${guides.map((o) => `<a href="/${o.slug}/">${esc(o.nav)}</a>`).join("")}</div>
      <div><h4>Project</h4><a href="${REPO}">Source code</a><a href="${REPO}/releases">Releases</a><a href="${REPO}/issues">Report a bug</a></div>
      <div><h4>Made by</h4><a href="https://plworkshop.xyz/">pl.workshop</a><a href="https://ko-fi.com/O5O81WN4E4">Ko-fi</a></div>
    </div>
  </footer>

  <script src="/vendor/lenis.min.js" defer></script>
  <script src="/site.js" defer></script>
  <!-- Cloudflare Web Analytics --><script type='module' src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "83a30d3e9e0849b4a4ccf4d311cd8fde"}'></script><!-- End Cloudflare Web Analytics -->
</body>
</html>
`;
}

const today = new Date().toISOString().slice(0, 10);
for (const g of guides) {
  mkdirSync(site + g.slug, { recursive: true });
  writeFileSync(site + g.slug + "/index.html", page(g));
}
writeFileSync(
  site + "sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${ORIGIN}/</loc><lastmod>${today}</lastmod></url>
${guides.map((g) => `  <url><loc>${ORIGIN}/${g.slug}/</loc><lastmod>${today}</lastmod></url>`).join("\n")}
</urlset>
`,
);
console.log(`${guides.length} guides + sitemap.xml written`);
