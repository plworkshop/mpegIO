// Live preview of the studio's effects. The picture goes through an SVG filter built from
// the same numbers the export uses (src-tauri → FFmpeg `lutrgb` + `colorchannelmixer`, with
// `rgbashift`, `gblur`, `lenscorrection`); vignette and grain are overlays. Sound goes
// through Web Audio (EQ, voice clarity, echo). Noise reduction is export-only.

import { useEffect, useMemo, useRef } from "react";

import { lookMatrix, type AudioFx, type Look } from "../../lib/video";

/** SVG filter `#id` for `look` on a picture `width` px wide (as shown). */
export function LookFilter({ id, look, width }: { id: string; look: Look; width: number }) {
  const m = lookMatrix(look);
  const slope = look.brightness * look.contrast;
  const intercept = 0.5 * (1 - look.contrast);
  const shift = look.chroma > 0.001 ? Math.max(0.5, look.chroma * 0.006 * width) : 0;
  const blur = look.blur * 0.01 * width;
  const lensMap = useMemo(() => (Math.abs(look.lens) > 0.001 ? lensDisplacement(look.lens) : null), [look.lens]);
  // The map moves pixels by up to |lens|·(1+…) of half the frame; scale is in px.
  const lensScale = Math.abs(look.lens) * width * 0.5;

  // Each stage reads the previous one.
  const afterLens = lensMap ? "lens" : "SourceGraphic";
  const afterChroma = shift > 0 ? "chroma" : afterLens;
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden>
      <defs>
        <filter id={id} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
          {lensMap && (
            <>
              <feImage href={lensMap} x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="lensmap" />
              <feDisplacementMap in="SourceGraphic" in2="lensmap" scale={lensScale} xChannelSelector="R" yChannelSelector="G" result="lens" />
            </>
          )}
          {shift > 0 && (
            <>
              <feColorMatrix in={afterLens} type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cr" />
              <feOffset in="cr" dx={-shift} result="cr2" />
              <feColorMatrix in={afterLens} type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="cg" />
              <feColorMatrix in={afterLens} type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="cb" />
              <feOffset in="cb" dx={shift} result="cb2" />
              <feComposite in="cr2" in2="cg" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="crg" />
              <feComposite in="crg" in2="cb2" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="chroma" />
            </>
          )}
          <feComponentTransfer in={afterChroma} result="tone">
            <feFuncR type="linear" slope={slope} intercept={intercept} />
            <feFuncG type="linear" slope={slope} intercept={intercept} />
            <feFuncB type="linear" slope={slope} intercept={intercept} />
          </feComponentTransfer>
          <feColorMatrix
            in="tone"
            type="matrix"
            values={`${m[0].join(" ")} 0 0  ${m[1].join(" ")} 0 0  ${m[2].join(" ")} 0 0  0 0 0 1 0`}
            result="color"
          />
          {blur > 0.05 && <feGaussianBlur in="color" stdDeviation={blur} />}
        </filter>
      </defs>
    </svg>
  );
}

/** A displacement map for barrel (lens > 0) or pincushion (< 0) distortion, as a data URL. */
function lensDisplacement(lens: number): string {
  const n = 96;
  const canvas = document.createElement("canvas");
  canvas.width = n;
  canvas.height = n;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(n, n);
  const k1 = -0.35 * lens;
  const k2 = -0.1 * lens;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const nx = (x / (n - 1)) * 2 - 1;
      const ny = (y / (n - 1)) * 2 - 1;
      const r2 = (nx * nx + ny * ny) / 2; // 1 at the corners
      // Same model as FFmpeg's lenscorrection: read from p·(1 + k1·r² + k2·r⁴).
      const f = k1 * r2 + k2 * r2 * r2;
      const dx = nx * f; // normalized to half the frame
      const dy = ny * f;
      const s = Math.max(Math.abs(lens), 1e-6);
      const i = (y * n + x) * 4;
      img.data[i] = Math.round(128 + (dx / s) * 127);
      img.data[i + 1] = Math.round(128 + (dy / s) * 127);
      img.data[i + 2] = 128;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}

/** Film grain that changes every frame, laid over the picture. */
export function GrainOverlay({ amount }: { amount: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || amount <= 0.001) return;
    // Fine grain at the screen's own pixel size (capped), not a small tile stretched up.
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = Math.min(1, 1600 / Math.max(1, rect.width * dpr));
    const w = Math.max(64, Math.round(rect.width * dpr * scale));
    const h = Math.max(64, Math.round(rect.height * dpr * scale));
    canvas.width = w;
    canvas.height = h;
    // A few frames of soft, film-like (roughly Gaussian) grey grain, cycled.
    const frames = Array.from({ length: 4 }, () => {
      const img = ctx.createImageData(w, h);
      for (let i = 0; i < img.data.length; i += 4) {
        const g = (Math.random() + Math.random() + Math.random() + Math.random()) / 4;
        const v = 128 + (g - 0.5) * 300;
        img.data[i] = v;
        img.data[i + 1] = v;
        img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      return img;
    });
    let frame = 0;
    let last = 0;
    let n = 0;
    const draw = (t: number) => {
      if (t - last > 42) {
        last = t;
        ctx.putImageData(frames[n++ % frames.length], 0, 0);
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [amount]);
  if (amount <= 0.001) return null;
  return <canvas ref={ref} className="grain-overlay" style={{ opacity: 0.1 + 0.35 * amount }} aria-hidden />;
}

export function vignetteStyle(v: number): React.CSSProperties | null {
  if (v <= 0.001) return null;
  return { background: `radial-gradient(ellipse at center, rgba(0,0,0,0) ${62 - 30 * v}%, rgba(0,0,0,${(0.35 + 0.55 * v).toFixed(2)}) 100%)` };
}

/**
 * Routes a media element's sound through Web Audio with the given effects. The graph is
 * built the first time an effect is switched on (it can't be undone for that element, so
 * neutral settings simply pass the sound through).
 */
export function useAudioFx(media: React.RefObject<HTMLMediaElement | null>, fx: AudioFx) {
  const graph = useRef<{
    ctx: AudioContext;
    highpass: BiquadFilterNode;
    presence: BiquadFilterNode;
    bass: BiquadFilterNode;
    mid: BiquadFilterNode;
    treble: BiquadFilterNode;
    comp: DynamicsCompressorNode;
    makeup: GainNode;
    echo1: GainNode;
    echo2: GainNode;
  } | null>(null);
  const active = fx.voice || fx.echo > 0.001 || Math.abs(fx.bass) > 0.05 || Math.abs(fx.mid) > 0.05 || Math.abs(fx.treble) > 0.05;

  useEffect(() => {
    const el = media.current;
    if (!el || (!active && !graph.current)) return;
    if (!graph.current) {
      try {
        const ctx = new AudioContext();
        const source = ctx.createMediaElementSource(el);
        const filter = (type: BiquadFilterType, frequency: number, q = 1) => {
          const f = ctx.createBiquadFilter();
          f.type = type;
          f.frequency.value = frequency;
          f.Q.value = q;
          return f;
        };
        const highpass = filter("highpass", 10, 0.7);
        const presence = filter("peaking", 3000, 1.2);
        const bass = filter("lowshelf", 100);
        const mid = filter("peaking", 1000, 1);
        const treble = filter("highshelf", 3000);
        const comp = ctx.createDynamicsCompressor();
        const makeup = ctx.createGain();
        const d1 = ctx.createDelay(1);
        const d2 = ctx.createDelay(1);
        d1.delayTime.value = 0.12;
        d2.delayTime.value = 0.24;
        const echo1 = ctx.createGain();
        const echo2 = ctx.createGain();
        source.connect(highpass).connect(presence).connect(bass).connect(mid).connect(treble).connect(comp).connect(makeup);
        makeup.connect(ctx.destination);
        makeup.connect(d1).connect(echo1).connect(ctx.destination);
        makeup.connect(d2).connect(echo2).connect(ctx.destination);
        graph.current = { ctx, highpass, presence, bass, mid, treble, comp, makeup, echo1, echo2 };
      } catch {
        return; // the sound plays as it is
      }
    }
    const g = graph.current;
    if (g.ctx.state === "suspended") void g.ctx.resume();
    g.highpass.frequency.value = fx.voice ? 80 : 10;
    g.presence.gain.value = fx.voice ? 3 : 0;
    g.bass.gain.value = fx.bass;
    g.mid.gain.value = fx.mid;
    g.treble.gain.value = fx.treble;
    g.comp.threshold.value = fx.voice ? -18 : 0;
    g.comp.ratio.value = fx.voice ? 3 : 1;
    g.comp.attack.value = 0.01;
    g.comp.release.value = 0.2;
    g.makeup.gain.value = fx.voice ? 2 : 1;
    g.echo1.gain.value = 0.35 * fx.echo;
    g.echo2.gain.value = 0.2 * fx.echo;
  }, [media, fx, active]);

  // Audio contexts start suspended until a user gesture: resume on play.
  useEffect(() => {
    const el = media.current;
    if (!el) return;
    const resume = () => graph.current && graph.current.ctx.state === "suspended" && void graph.current.ctx.resume();
    el.addEventListener("play", resume);
    return () => el.removeEventListener("play", resume);
  }, [media]);
}
