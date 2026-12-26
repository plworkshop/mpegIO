// mpegIO landing page: repository links, latest release, demo video, scroll animations.
(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Holiday dress: snow over the hero and a Santa hat on the logo, 1 December to 10 January.
  const today = new Date();
  const festive = today.getMonth() === 11 || (today.getMonth() === 0 && today.getDate() <= 10);
  if (festive) santaHat();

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
  // "Download" saves this computer's file at once: the page carries direct links to the .exe and
  // the .dmg, and the GitHub API only moves them on when a newer release is out.
  {
    const mac = document.documentElement.dataset.os === "mac";
    const set = (sel, url) => { if (url) for (const a of document.querySelectorAll(sel)) a.href = url; };
    if (mac) set(".js-download", document.querySelector(".js-dl-mac")?.href);
    if (repo) fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { Accept: "application/vnd.github+json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((release) => {
        if (!release) return;
        const url = (re) => (release.assets || []).find((a) => re.test(a.name))?.browser_download_url;
        const exe = url(/x64-setup\.exe$/i), dmg = url(/_aarch64\.dmg$/i);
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
  splitButtons();

  // Split download button: the arrow opens the list of systems. It opens downward, or upward when
  // the section would cut it off. Esc, a click elsewhere or leaving with Tab closes it.
  function splitButtons() {
    for (const split of document.querySelectorAll(".js-split")) {
      const toggle = split.querySelector(".split-toggle");
      const menu = split.querySelector(".split-menu");
      const items = [...menu.querySelectorAll("a")];
      const isOpen = () => split.classList.contains("open");
      const set = (open) => {
        if (open === isOpen()) return;
        if (open) {
          const box = split.closest(".hero-x");
          const floor = Math.min(innerHeight, box ? box.getBoundingClientRect().bottom : Infinity);
          // Take the side first, unanimated, so the list slides out of the button either way.
          menu.style.transition = "none";
          split.classList.toggle("up", split.getBoundingClientRect().bottom + menu.offsetHeight + 16 > floor);
          getComputedStyle(menu).transform;
          menu.style.transition = "";
        }
        split.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", String(open));
      };
      toggle.addEventListener("click", () => set(!isOpen()));
      menu.addEventListener("click", (e) => { if (e.target.closest("a")) set(false); });
      document.addEventListener("pointerdown", (e) => { if (!split.contains(e.target)) set(false); });
      split.addEventListener("focusout", (e) => { if (e.relatedTarget && !split.contains(e.relatedTarget)) set(false); });
      split.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && isOpen()) { set(false); toggle.focus(); return; }
        const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        if (!step || !(isOpen() || e.target === toggle)) return;
        e.preventDefault();
        set(true);
        const at = items.indexOf(document.activeElement);
        items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length].focus();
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

  // The hat drops onto the logo mark (style.css, .santa-hat).
  function santaHat() {
    const mark = document.querySelector(".nav .brand-mark");
    if (!mark) return;
    mark.insertAdjacentHTML("afterend", `<svg class="santa-hat" viewBox="0 0 48 40" aria-hidden="true">
      <g class="hat-gap"><path d="M43 30C43 16 36 3 23 3 11 3 5 12 4 24c5-5 9-7 13-6-3 3-4 7-4 12Z"/><rect x="9" y="27" width="38" height="9.5" rx="4.75"/><circle cx="4.5" cy="25" r="4.5"/></g>
      <path fill="#c3071c" d="M43 30C43 16 36 3 23 3 11 3 5 12 4 24c5-5 9-7 13-6-3 3-4 7-4 12Z"/>
      <path fill="#8f0014" d="M17 18c-3 3-4 7-4 12h6c0-5 2-9 6-12-2-2-5-2-8 0Z"/>
      <rect fill="#fff" x="9" y="27" width="38" height="9.5" rx="4.75"/>
      <circle fill="#fff" cx="4.5" cy="25" r="4.5"/>
    </svg>`);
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

    // ---- Snow ----
    // Falls from the very top of the page: the bar has its own small canvas, the rest is drawn into
    // the dot field, so it passes behind the app window. It thins out to nothing before the headline.
    // Every flake's place follows from the time alone, so nothing drifts or jumps after a pause.
    const flakes = [];
    let bar = null, barCtx = null, barH = 0, softFlake = null, crystal = null, snowStart = 0, reach = 0;
    const brush = { x: 0, y: 0, k: 0 };
    if (festive) {
      bar = document.createElement("canvas");
      bar.className = "nav-snow"; bar.setAttribute("aria-hidden", "true");
      nav.prepend(bar);
      barCtx = bar.getContext("2d");
      softFlake = sprite((c) => {
        const g = c.createRadialGradient(0, 0, 0, 0, 0, 32);
        g.addColorStop(0, "#fff"); g.addColorStop(0.45, "rgba(255, 255, 255, 0.9)"); g.addColorStop(1, "rgba(255, 255, 255, 0)");
        c.fillStyle = g; c.fillRect(-32, -32, 64, 64);
      });
      crystal = sprite((c) => {
        c.strokeStyle = "#fff"; c.lineWidth = 2.8; c.lineCap = "round";
        c.beginPath();
        for (let arm = 0; arm < 6; arm++) {
          c.moveTo(0, 0); c.lineTo(0, -28);
          c.moveTo(-8, -24); c.lineTo(0, -16); c.lineTo(8, -24);
          c.rotate(Math.PI / 3);
        }
        c.stroke();
      });
    }
    function sprite(paint) {
      const s = document.createElement("canvas");
      s.width = s.height = 64;
      const c = s.getContext("2d");
      c.translate(32, 32); paint(c);
      return s;
    }
    function layFlakes() {
      barH = section.offsetTop;
      reach = barH + section.querySelector(".hero-text").offsetTop - 8;
      bar.width = Math.round(W * dpr); bar.height = Math.round(barH * dpr);
      const count = Math.round(Math.min(190, Math.max(76, W / 8)));
      while (flakes.length < count) {
        const near = Math.random(), big = flakes.length % 6 === 0;
        flakes.push({
          x: Math.random(), y: Math.random(), big, size: big ? 13 + near * 7 : 3 + near * 5,
          fall: 22 + near * 34, sway: 10 + Math.random() * 22, pace: 0.5 + Math.random() * 0.6,
          phase: Math.random() * 6.2832, spin: (Math.random() - 0.5) * 0.8, alpha: 0.55 + near * 0.45,
        });
      }
      flakes.length = count;
    }
    function drawSnow(t) {
      if (!snowStart) snowStart = t;
      const intro = reduced ? 1 : Math.min(1, (t - snowStart) / 1.6);
      const span = reach + 24, scroll = nav.offsetTop;
      if (pointer.in) { brush.x = pointer.sx; brush.y = pointer.sy; }
      brush.k += ((pointer.in ? 1 : 0) - brush.k) * 0.08;
      barCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      barCtx.clearRect(0, 0, W, barH);
      for (const f of flakes) {
        // Counted in laps, not pixels: a resize stretches the snow instead of shuffling it.
        const way = f.y + (f.fall * t) / 560, lap = Math.floor(way);
        const y = (way - lap) * span - 12;
        // Each lap starts somewhere else along the width.
        let x = ((f.x + lap * 0.618) % 1) * (W + 60) - 30 + Math.sin(t * f.pace + f.phase) * f.sway;
        const left = Math.min(1, Math.max(0, (reach - y) / (reach * 0.55)));
        const alpha = intro * f.alpha * left * left * (3 - 2 * left);
        if (alpha < 0.01) continue;
        let yHero = y - barH;
        // The pointer brushes flakes aside, as it does the dots.
        const dx = x - brush.x, dy = yHero - brush.y, d = Math.hypot(dx, dy);
        if (d < 150 && d > 0.01) { const k = 1 - d / 150, e = k * k * (3 - 2 * k) * Math.min(1, d / 40) * 24 * brush.k; x += (dx / d) * e; yHero += (dy / d) * e; }
        const turn = f.big ? f.phase + t * f.spin : 0;
        stamp(ctx, f, x, yHero, alpha, turn);
        // Only the small ones in the bar, so its links stay clean.
        if (!f.big && y - scroll < barH + 12) stamp(barCtx, f, x, yHero + barH - scroll, alpha, turn);
      }
      ctx.globalAlpha = 1;
    }
    function stamp(c, f, x, y, alpha, turn) {
      const s = f.size;
      c.globalAlpha = alpha;
      if (!f.big) { c.drawImage(softFlake, x - s / 2, y - s / 2, s, s); return; }
      c.translate(x, y); c.rotate(turn);
      c.drawImage(crystal, -s / 2, -s / 2, s, s);
      c.rotate(-turn); c.translate(-x, -y);
    }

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
      if (festive) layFlakes();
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

      if (festive) drawSnow(t);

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
      if (reduced || e.target.closest("a, button, .split")) return;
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
