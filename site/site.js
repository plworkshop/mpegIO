// mpegIO landing page: repository links, latest release, demo video, scroll animations.
(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- Smooth scrolling (Lenis); anchors glide too. Off with reduced motion. ----------
  if (!reduced && window.Lenis) {
    new window.Lenis({ autoRaf: true, lerp: 0.09, wheelMultiplier: 0.95, anchors: { offset: -72 } });
  }

  // ---------- Repository links ----------
  // From the GitHub Pages address (owner.github.io/repo/), or <html data-repo="owner/repo">
  // when the site runs on its own domain.
  function repository() {
    const set = document.documentElement.dataset.repo;
    if (set) return set;
    const host = location.hostname;
    if (host.endsWith(".github.io")) {
      const owner = host.slice(0, -".github.io".length);
      const repo = location.pathname.split("/").filter(Boolean)[0];
      if (owner && repo) return `${owner}/${repo}`;
    }
    return null;
  }
  const repo = repository();
  const base = repo ? `https://github.com/${repo}` : null;
  for (const a of document.querySelectorAll(".js-repo")) {
    if (base) a.href = base + (a.dataset.path || "");
    else a.removeAttribute("href");
  }
  // "Download" goes straight to this OS's file of the latest release when the API answers
  // (the .exe on Windows, the Apple Silicon .dmg on a Mac); otherwise to the releases page.
  if (repo) {
    const mac = document.documentElement.dataset.os === "mac";
    fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: "application/vnd.github+json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((release) => {
        if (!release) return;
        const asset = (re) => (release.assets || []).find((a) => re.test(a.name));
        const exe = asset(/x64-setup\.exe$/i);
        const dmg = asset(/_aarch64\.dmg$/i);
        const set = (sel, file) => { if (file) for (const a of document.querySelectorAll(sel)) a.href = file.browser_download_url; };
        set(".js-download", mac ? dmg : exe);
        set(".js-dl-win", exe);
        set(".js-dl-mac", dmg);
        if (release.tag_name) for (const v of document.querySelectorAll(".js-version")) v.textContent = release.tag_name;
      })
      .catch(() => {});
  }

  // ---------- Hero video: size for the screen, play only while visible ----------
  const video = document.querySelector(".js-hero-video");
  if (video) {
    const big = window.innerWidth * (window.devicePixelRatio || 1) > 2000;
    video.src = big ? "media/hero.mp4" : "media/hero-1920.mp4";
    if (reduced) video.controls = true;
    else new IntersectionObserver(([e]) => (e.isIntersecting ? video.play().catch(() => {}) : video.pause()), { threshold: 0.2 }).observe(video);
  }

  // ---------- Reveal on scroll (staggered within a section) ----------
  const reveals = document.querySelectorAll(".reveal");
  for (const section of document.querySelectorAll("section, footer")) {
    section.querySelectorAll(".reveal").forEach((el, i) => el.style.setProperty("--d", `${Math.min(i, 6) * 0.08}s`));
  }
  if (reduced || !("IntersectionObserver" in window)) reveals.forEach((el) => el.classList.add("in"));
  else {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.12 });
    reveals.forEach((el) => io.observe(el));
  }

  // ---------- Statement: words light up as it scrolls through the view ----------
  const statement = document.querySelector(".js-words");
  let words = [];
  if (statement) {
    const hot = new Set(["convert,", "crop,", "grade,", "caption,", "export.", "computer."]);
    statement.innerHTML = statement.textContent.trim().split(/\s+/)
      .map((w) => `<span class="w${hot.has(w) ? " hot" : ""}">${w}</span>`).join(" ");
    words = [...statement.querySelectorAll(".w")];
  }

  // ---------- Statement progress, on scroll ----------
  let ticking = false;
  function onScroll() {
    ticking = false;
    const vh = window.innerHeight;
    if (words.length) {
      const r = statement.getBoundingClientRect();
      const k = reduced ? 1 : Math.min(1, Math.max(0, (vh * 0.85 - r.top) / (r.height + vh * 0.35)));
      const n = Math.round(k * words.length);
      words.forEach((w, i) => w.classList.toggle("on", i < n));
    }
  }
  addEventListener("scroll", () => { if (!ticking) { ticking = true; requestAnimationFrame(onScroll); } }, { passive: true });
  addEventListener("resize", onScroll);
  onScroll();

  // ---------- Bento: spotlight follows the pointer ----------
  for (const cell of document.querySelectorAll(".cell")) {
    cell.addEventListener("pointermove", (e) => {
      const r = cell.getBoundingClientRect();
      cell.style.setProperty("--mx", `${e.clientX - r.left}px`);
      cell.style.setProperty("--my", `${e.clientY - r.top}px`);
    });
  }

  // ---------- Screenshots: dark or light ----------
  const buttons = document.querySelectorAll(".theme-switch button");
  for (const button of buttons) {
    button.addEventListener("click", () => {
      const theme = button.dataset.theme;
      for (const b of buttons) b.setAttribute("aria-pressed", String(b === button));
      for (const img of document.querySelectorAll("img[data-shot]")) {
        const src = `media/${img.dataset.shot}${theme === "light" ? "-light" : ""}.webp`;
        if (img.getAttribute("src") === src) continue;
        img.classList.add("swapping");
        const next = new Image();
        next.onload = () => { img.src = src; img.classList.remove("swapping"); };
        next.src = src;
      }
    });
  }

  // ---------- Formats marquee: duplicate each row for a seamless loop ----------
  for (const track of document.querySelectorAll(".track")) {
    for (const chip of [...track.children]) {
      const copy = chip.cloneNode(true);
      copy.setAttribute("aria-hidden", "true");
      track.appendChild(copy);
    }
  }

  // ---------- Terminal: lines appear as if typed, once it is in view ----------
  const term = document.querySelector(".terminal");
  if (term && !reduced && "IntersectionObserver" in window) {
    const lines = [...term.querySelectorAll(".line")];
    term.classList.add("typing");
    const caret = document.createElement("span");
    caret.className = "caret";
    const io = new IntersectionObserver(async ([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      for (const line of lines) {
        const cmd = line.querySelector(".cmd");
        line.classList.add("shown");
        if (cmd) {
          // The untyped rest stays in the line, hidden, so its width never changes while typing
          // (no new scrollbar, no rewrapping) and nothing below the terminal moves.
          const text = cmd.textContent;
          const typed = document.createElement("span");
          const rest = document.createElement("span");
          rest.className = "rest";
          cmd.textContent = "";
          cmd.append(typed, caret, rest);
          for (let i = 1; i <= text.length; i++) { typed.textContent = text.slice(0, i); rest.textContent = text.slice(i); await wait(18 + Math.random() * 30); }
          await wait(380);
        } else await wait(line.textContent.trim() ? 160 : 60);
      }
      lines.at(-1).appendChild(caret);
    }, { threshold: 0.4 });
    io.observe(term);
  }
  function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

  hero();
  rotator();
  disclosures();
  copyButtons();

  // Copy buttons (the Mac install command): "Copied" for a moment, then back.
  function copyButtons() {
    for (const button of document.querySelectorAll(".js-copy")) {
      const label = button.querySelector(".copy-label");
      let timer = 0;
      const show = (text, ok) => {
        button.classList.toggle("copied", ok);
        label.textContent = text;
        clearTimeout(timer);
        timer = setTimeout(() => { button.classList.remove("copied"); label.textContent = "Copy"; }, ok ? 1800 : 3200);
      };
      button.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(button.dataset.copy); show("Copied", true); return; } catch {}
        // Clipboard refused (no permission): select the command so ⌘C copies it.
        const code = button.parentElement.querySelector("code");
        const range = document.createRange();
        range.selectNodeContents(code);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        let copied = false;
        try { copied = document.execCommand("copy"); } catch {}
        show(copied ? "Copied" : "Press ⌘C", copied);
      });
    }
  }
  navCurrent();
  accordion();

  // The nav link of the section in view stays underlined.
  function navCurrent() {
    const links = [...document.querySelectorAll('.nav nav a[href^="#"]')];
    const byId = new Map(links.map((a) => [a.getAttribute("href").slice(1), a]));
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const link = byId.get(e.target.id);
        if (link && e.isIntersecting) links.forEach((a) => a.setAttribute("aria-current", String(a === link)));
      }
    }, { rootMargin: "-45% 0px -50% 0px" });
    byId.forEach((_, id) => { const el = document.getElementById(id); if (el) io.observe(el); });
    // Above the first section nothing is underlined.
    const hero = document.querySelector(".js-hero");
    if (hero) new IntersectionObserver(([e]) => { if (e.isIntersecting) links.forEach((a) => a.setAttribute("aria-current", "false")); }, { threshold: 0.4 })
      .observe(hero);
  }

  // FAQ: the answer unrolls to its height while it comes out of a blur; closing plays it back.
  // A click mid-way turns around from where it is. Reduced motion keeps the native toggle.
  function accordion() {
    if (reduced || !Element.prototype.animate) return;
    for (const item of document.querySelectorAll(".faq-list details")) {
      const answer = item.querySelector("p");
      let motion = null;
      item.querySelector("summary").addEventListener("click", (e) => {
        e.preventDefault();
        const opening = !item.open || item.classList.contains("closing");
        const shut = { height: "0px", paddingBottom: "0px", opacity: 0, filter: "blur(6px)" };
        const look = () => {
          const { height, paddingBottom, opacity, filter } = getComputedStyle(answer);
          return { height, paddingBottom, opacity, filter: filter === "none" ? "blur(0px)" : filter };
        };
        const from = item.open ? look() : shut;
        motion?.cancel();
        item.open = true;
        const to = opening ? look() : shut;
        item.classList.add("moving");
        item.classList.toggle("closing", !opening);
        motion = answer.animate([from, to], { duration: 300, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "both" });
        motion.onfinish = () => {
          if (!opening) item.open = false;
          item.classList.remove("moving", "closing");
          motion.cancel();
          motion = null;
        };
      });
    }
  }

  // Disclosures: the answer's room is always kept, so opening only fades it in — the page
  // height never changes and nothing moves. Esc or a click elsewhere closes it.
  function disclosures() {
    for (const note of document.querySelectorAll(".js-note")) {
      const toggle = note.querySelector(".note-toggle");
      const answer = note.querySelector(".note-answer");
      const set = (open) => {
        note.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", String(open));
        answer.inert = !open;
      };
      toggle.addEventListener("click", () => set(!note.classList.contains("open")));
      document.addEventListener("click", (e) => { if (!note.contains(e.target)) set(false); });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
    }
  }

  // Rotating verb in the hero headline ("Convert it." → "Edit it." → ...).
  function rotator() {
    const rot = document.querySelector(".js-rot");
    if (!rot || reduced) return;
    const words = rot.dataset.words.split(",");
    let index = 0, timer = 0, visible = true;
    const split = (word, cls) => {
      const el = document.createElement("span");
      el.className = `rot-word ${cls}`;
      [...word].forEach((c, i) => { const ch = document.createElement("span"); ch.className = "ch"; ch.style.setProperty("--i", i); ch.textContent = c; el.appendChild(ch); });
      return el;
    };
    const widthOf = (el) => { const w = el.getBoundingClientRect().width; return w; };
    // Fix the starting width so the first change can animate from it.
    const first = rot.querySelector(".rot-word");
    rot.style.width = `${widthOf(first)}px`;
    function next() {
      index = (index + 1) % words.length;
      const old = rot.querySelector(".rot-word:not(.out)");
      const fresh = split(words[index], "in");
      old.classList.remove("in"); old.classList.add("out");
      if (!old.querySelector(".ch")) { const t = old.textContent; old.textContent = ""; [...t].forEach((c, i) => { const ch = document.createElement("span"); ch.className = "ch"; ch.style.setProperty("--i", i); ch.textContent = c; old.appendChild(ch); }); }
      rot.appendChild(fresh);
      const w = widthOf(fresh);
      // Grow at once when the next word is wider; shrink only once the old letters have left.
      if (w >= parseFloat(rot.style.width)) rot.style.width = `${w}px`;
      else setTimeout(() => { rot.style.width = `${w}px`; }, 380);
      setTimeout(() => old.remove(), 900);
    }
    const start = () => { if (!timer) timer = setInterval(next, 2600); };
    const stop = () => { clearInterval(timer); timer = 0; };
    new IntersectionObserver(([e]) => { visible = e.isIntersecting; visible && !document.hidden ? start() : stop(); }).observe(rot);
    document.addEventListener("visibilitychange", () => (visible && !document.hidden ? start() : stop()));
    addEventListener("resize", () => { const cur = rot.querySelector(".rot-word:not(.out)"); if (cur) rot.style.width = `${widthOf(cur)}px`; });
    if (document.fonts) document.fonts.ready.then(() => { const cur = rot.querySelector(".rot-word:not(.out)"); if (cur) rot.style.width = `${widthOf(cur)}px`; });
  }

  // ======================================================================
  // Hero: interactive dot field, product colour reveal, scenes, nav colour
  // ======================================================================
  function hero() {
    const section = document.querySelector(".js-hero");
    if (!section) return;
    const nav = document.querySelector(".nav");
    const canvas = section.querySelector(".js-dots");
    const product = section.querySelector(".js-product");
    const tint = section.querySelector(".js-tint");
    const ctx = canvas.getContext("2d");

    // Nav is orange while it sits on the hero, dark after.
    new IntersectionObserver(([e]) => nav.classList.toggle("on-hero", e.isIntersecting), { rootMargin: "-70px 0px 0px 0px", threshold: 0 })
      .observe(section);

    // ---- Scenes: chapter buttons seek the demo video ----
    const scenes = [...section.querySelectorAll(".js-scene")];
    const starts = scenes.map((b) => parseFloat(b.dataset.start));
    const current = () => { const t = video.currentTime; let i = 0; starts.forEach((s, k) => { if (t >= s) i = k; }); return i; };
    const go = (i) => { const n = (i + scenes.length) % scenes.length; video.currentTime = starts[n] + 0.01; video.play().catch(() => {}); };
    scenes.forEach((b, i) => b.addEventListener("click", () => go(i)));
    video.addEventListener("timeupdate", () => {
      const i = current(), t = video.currentTime, end = i + 1 < starts.length ? starts[i + 1] : video.duration || 25;
      scenes.forEach((b, k) => {
        b.classList.toggle("active", k === i);
        b.querySelector("i").style.setProperty("--p", k < i ? 1 : k > i ? 0 : (t - starts[i]) / (end - starts[i]));
      });
    });

    // ---- Dot field ----
    const GAP = 22;
    let W = 0, H = 0, dpr = 1, dots = [];
    const pointer = { x: -9999, y: -9999, sx: -9999, sy: -9999, in: false };
    const ripples = [];   // { x, y, t }
    const tokens = [];    // flying format chips
    const NAMES = ["MP4", "WEBP", "AVIF", "GIF", "MOV", "PNG", "MP3", "FLAC", "HEIC", "JPG", "WEBM", "PRORES"];

    function resize() {
      const r = section.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = r.width; H = r.height;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      dots = [];
      const ox = (W % GAP) / 2, oy = (H % GAP) / 2;
      for (let y = oy; y <= H; y += GAP) for (let x = ox; x <= W; x += GAP) dots.push(x, y);
      if (reduced) draw(0);
    }

    function draw(time) {
      const t = time / 1000;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      pointer.sx += (pointer.x - pointer.sx) * 0.18;
      pointer.sy += (pointer.y - pointer.sy) * 0.18;
      const R = 150;
      for (let i = 0; i < dots.length; i += 2) {
        let x = dots[i], y = dots[i + 1];
        // ambient: a slow diagonal swell
        let size = 1.15 + 0.45 * Math.sin(x * 0.012 + y * 0.008 - t * 0.9);
        let alpha = 0.16 + 0.06 * Math.sin(x * 0.01 - y * 0.012 + t * 0.7);
        // pointer lens: dots grow and lean away
        const dx = x - pointer.sx, dy = y - pointer.sy, d = Math.hypot(dx, dy);
        if (d < R) {
          const k = 1 - d / R, e = k * k * (3 - 2 * k);
          size += e * 3.2; alpha += e * 0.42;
          if (d > 0.01) { x += (dx / d) * e * 9; y += (dy / d) * e * 9; }
        }
        // click ripples: a ring that pushes dots outward
        for (const rp of ripples) {
          const age = t - rp.t, ring = age * 620, band = 70;
          const rx = dots[i] - rp.x, ry = dots[i + 1] - rp.y, rd = Math.hypot(rx, ry);
          const a = Math.max(0, 1 - Math.abs(rd - ring) / band) * Math.max(0, 1 - age / 1.6);
          if (a > 0) { size += a * 3.4; alpha += a * 0.5; if (rd > 0.01) { x += (rx / rd) * a * 14; y += (ry / rd) * a * 14; } }
        }
        ctx.fillStyle = `rgba(36, 6, 0, ${Math.min(0.85, alpha)})`;
        ctx.beginPath(); ctx.arc(x, y, size, 0, 6.2832); ctx.fill();
      }
      for (let i = ripples.length - 1; i >= 0; i--) if (t - ripples[i].t > 1.7) ripples.splice(i, 1);

      // flying format chips
      ctx.font = '600 12px "Geist Mono", monospace';
      ctx.textBaseline = "middle"; ctx.textAlign = "center";
      for (let i = tokens.length - 1; i >= 0; i--) {
        const k = tokens[i], age = t - k.t;
        if (age < 0) continue;
        if (age > 1.5) { tokens.splice(i, 1); continue; }
        const e = 1 - Math.pow(1 - Math.min(1, age / 1.1), 3);
        const x = k.x + k.vx * e, y = k.y + k.vy * e - age * 18;
        const a = age < 0.15 ? age / 0.15 : Math.max(0, 1 - (age - 0.8) / 0.7);
        const w = ctx.measureText(k.name).width + 20;
        ctx.save(); ctx.globalAlpha = a; ctx.translate(x, y); ctx.rotate(k.rot * e);
        ctx.fillStyle = "#140703"; roundRect(-w / 2, -13, w, 26, 13); ctx.fill();
        ctx.fillStyle = "#fff"; ctx.fillText(k.name, 0, 1);
        ctx.restore();
      }
    }
    function roundRect(x, y, w, h, r) {
      ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    }

    let running = false, visible = true, raf = 0;
    function loop(time) { draw(time); raf = running ? requestAnimationFrame(loop) : 0; }
    function setRunning(on) { running = on && !reduced; if (running && !raf) raf = requestAnimationFrame(loop); }
    new IntersectionObserver(([e]) => { visible = e.isIntersecting; setRunning(visible && !document.hidden); }).observe(section);
    document.addEventListener("visibilitychange", () => setRunning(visible && !document.hidden));
    addEventListener("resize", resize);
    resize();
    if (document.fonts) document.fonts.ready.then(resize);

    const local = (e) => { const r = section.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    section.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (!pointer.in) { pointer.sx = p.x; pointer.sy = p.y; }
      pointer.x = p.x; pointer.y = p.y; pointer.in = true;
    });
    section.addEventListener("pointerleave", () => { pointer.x = pointer.y = -9999; pointer.in = false; });
    section.addEventListener("click", (e) => {
      if (reduced || e.target.closest("a, button")) return;
      section.classList.add("touched");
      const p = local(e), now = performance.now() / 1000;
      ripples.push({ x: p.x, y: p.y, t: now });
      const n = 3 + Math.floor(Math.random() * 2);
      const pool = NAMES.slice().sort(() => Math.random() - 0.5);
      const base = -Math.PI / 2 - ((n - 1) * 0.75) / 2;
      for (let i = 0; i < n; i++) {
        const ang = base + i * 0.75 + (Math.random() - 0.5) * 0.3;
        const dist = 110 + Math.random() * 70;
        tokens.push({ name: pool[i], x: p.x, y: p.y, vx: Math.cos(ang) * dist, vy: Math.sin(ang) * dist, rot: (Math.random() - 0.5) * 0.5, t: now + i * 0.05 });
      }
    });

    // ---- Product: orange monochrome; a colour lens follows the pointer; click keeps it in colour ----
    const win = product.querySelector(".window");
    const lens = document.createElement("div");
    lens.className = "lens"; document.body.appendChild(lens);
    let r = 0, rTarget = 0, colour = false, lx = 0, ly = 0, tx = 0, ty = 0;
    let wave = null; // { from, to, x, y, t0, dur, cover }
    const easeOut = (k) => 1 - Math.pow(1 - k, 3);
    function lensLoop(now) {
      if (wave) {
        const k = Math.min(1, (now - wave.t0) / wave.dur);
        r = wave.from + (wave.to - wave.from) * easeOut(k);
        lx = wave.x; ly = wave.y;
        if (k >= 1) {
          if (wave.cover) { tint.classList.remove("cover"); r = 0; rTarget = product.matches(":hover") ? 190 : 0; lx = tx; ly = ty; }
          else rTarget = r;
          wave = null;
        }
      } else {
        r += (rTarget - r) * 0.12;
        lx += (tx - lx) * 0.25; ly += (ty - ly) * 0.25;
      }
      tint.style.setProperty("--r", `${r.toFixed(1)}px`);
      tint.style.setProperty("--x", `${lx.toFixed(1)}px`);
      tint.style.setProperty("--y", `${ly.toFixed(1)}px`);
      if (wave || Math.abs(rTarget - r) > 0.5 || product.matches(":hover")) requestAnimationFrame(lensLoop); else lensActive = false;
    }
    let lensActive = false;
    const kick = () => { if (!lensActive) { lensActive = true; requestAnimationFrame(lensLoop); } };
    product.addEventListener("pointermove", (e) => {
      const b = tint.getBoundingClientRect();
      tx = e.clientX - b.left; ty = e.clientY - b.top;
      if (!colour && !wave) rTarget = 190;
      lens.style.setProperty("--cx", `${e.clientX}px`); lens.style.setProperty("--cy", `${e.clientY}px`);
      lens.classList.add("on");
      if (!reduced) {
        const px = (e.clientX - b.left) / b.width - 0.5, py = (e.clientY - b.top) / b.height - 0.5;
        win.style.setProperty("--ry", `${(px * 5).toFixed(2)}deg`); win.style.setProperty("--rx", `${(-py * 4).toFixed(2)}deg`);
      }
      kick();
    });
    product.addEventListener("pointerleave", () => {
      if (!colour && !wave) rTarget = 0;
      lens.classList.remove("on");
      win.style.setProperty("--rx", "0deg"); win.style.setProperty("--ry", "0deg");
      kick();
    });
    // Click: the colour spreads from the pointer like a wave; click again and the orange flows back.
    product.addEventListener("click", (e) => {
      const b = tint.getBoundingClientRect();
      const x = e.clientX - b.left, y = e.clientY - b.top;
      const far = Math.max(Math.hypot(x, y), Math.hypot(b.width - x, y), Math.hypot(x, b.height - y), Math.hypot(b.width - x, b.height - y)) + 80;
      colour = !colour;
      if (reduced) { tint.classList.remove("cover"); r = rTarget = colour ? far : 0; kick(); return; }
      if (colour) wave = { from: r, to: far, x, y, t0: performance.now(), dur: 1500, cover: false };
      else { tint.classList.add("cover"); r = 0; wave = { from: 0, to: far, x, y, t0: performance.now(), dur: 1500, cover: true }; }
      lens.style.setProperty("--cs", colour ? 0.6 : 1);
      kick();
    });
  }
})();
