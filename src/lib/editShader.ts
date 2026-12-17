// WebGL2 preview renderer. The color math is a line-by-line port of
// crates/mpegio-core/src/edit.rs (adjust_pixel, denoise) — keep the two in sync, so the
// preview matches the exported file. Rotation / flip are done by remapping texture
// coordinates. Noise reduction runs on preview pixels here and on full-resolution pixels
// in the export, so on screen it is an approximation.

import { curveLut, curvesAreIdentity, type Curves } from "./curves";
import type { EditRecipe } from "./edit";

const VERTEX = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, (1.0 - a_pos.y) * 0.5); // top-left origin
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_image;
uniform int u_rotate;     // quarter turns clockwise
uniform float u_angle;    // straighten, radians clockwise (after the quarter turns and flips)
uniform vec2 u_flip;      // 1.0 = flipped
uniform bool u_bypass;    // show the original colors
uniform float u_exposure, u_contrast, u_highlights, u_shadows;
uniform float u_temperature, u_tint, u_saturation, u_vibrance;
uniform float u_noise, u_colorNoise, u_grain;
uniform sampler2D u_curve; // 256×1 lookup table per channel
uniform bool u_curves;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

float toLinear(float c) { return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4); }
float toSrgb(float c) { return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055; }

vec2 sourceUv(vec2 uv) {
  // The export rotates, then flips; undo the flip first, then the rotation.
  if (u_flip.x > 0.5) uv.x = 1.0 - uv.x;
  if (u_flip.y > 0.5) uv.y = 1.0 - uv.y;
  if (u_rotate == 1) return vec2(uv.y, 1.0 - uv.x);
  if (u_rotate == 2) return vec2(1.0 - uv.x, 1.0 - uv.y);
  if (u_rotate == 3) return vec2(1.0 - uv.y, uv.x);
  return uv;
}

vec3 toYcc(vec3 c) {
  float y = dot(c, LUMA);
  return vec3(y, (c.b - y) / 1.8556, (c.r - y) / 1.5748);
}

vec3 fromYcc(vec3 v) {
  float r = v.x + 1.5748 * v.z;
  float b = v.x + 1.8556 * v.y;
  float g = (v.x - LUMA.r * r - LUMA.b * b) / LUMA.g;
  return vec3(r, g, b);
}

// Edge-preserving noise reduction: bilateral luminance + edge-aware chroma blur (5×5).
vec3 denoised(vec2 uv) {
  ivec2 size = textureSize(u_image, 0);
  ivec2 p = clamp(ivec2(uv * vec2(size)), ivec2(0), size - 1);
  vec3 c = toYcc(texelFetch(u_image, p, 0).rgb);
  float sr = 0.01 + 0.12 * u_noise;
  float lumaInv = 1.0 / (2.0 * sr * sr);
  float edgeInv = 1.0 / (2.0 * 0.08 * 0.08);
  float ly = 0.0, lw = 0.0, cb = 0.0, cr = 0.0, cw = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec3 s = toYcc(texelFetch(u_image, clamp(p + ivec2(dx, dy), ivec2(0), size - 1), 0).rgb);
      float d = s.x - c.x;
      float dd = float(dx * dx + dy * dy);
      float wl = exp(-dd / (2.0 * 1.5 * 1.5)) * exp(-d * d * lumaInv);
      ly += s.x * wl;
      lw += wl;
      float wc = exp(-dd / (2.0 * 2.0 * 2.0)) * exp(-d * d * edgeInv);
      cb += s.y * wc;
      cr += s.z * wc;
      cw += wc;
    }
  }
  float y = u_noise > 0.0 ? ly / lw : c.x;
  vec3 o = vec3(y, c.y + (cb / cw - c.y) * u_colorNoise, c.z + (cr / cw - c.z) * u_colorNoise);
  return clamp(fromYcc(o), 0.0, 1.0);
}

// Grain: deterministic value noise, same hash and constants as edit.rs (grain_pixel).
float hash(ivec2 p) {
  uint h = uint(p.x) * 0x8da6b343u ^ uint(p.y) * 0xd8163841u;
  h ^= h >> 13u;
  h *= 0x5bd1e995u;
  h ^= h >> 15u;
  return float(h) / 4294967295.0;
}

float valueNoise(vec2 g) {
  vec2 i = floor(g);
  vec2 f = fract(g);
  f = f * f * (3.0 - 2.0 * f);
  ivec2 c = ivec2(i);
  float top = mix(hash(c), hash(c + ivec2(1, 0)), f.x);
  float bottom = mix(hash(c + ivec2(0, 1)), hash(c + ivec2(1, 1)), f.x);
  return mix(top, bottom, f.y);
}

vec3 grain(vec3 rgb, vec2 uv) {
  vec2 size = vec2(textureSize(u_image, 0));
  if (u_rotate == 1 || u_rotate == 3) size = size.yx;
  vec2 grid = 1500.0 * size / max(size.x, size.y);
  float n = valueNoise(uv * grid) * 2.0 - 1.0;
  float l = dot(rgb, LUMA);
  float weight = 1.0 - 0.6 * pow(2.0 * l - 1.0, 2.0);
  return clamp(rgb + n * u_grain * 0.16 * weight, 0.0, 1.0);
}

vec3 adjust(vec3 rgb) {
  // 1. Exposure and white balance, in linear light.
  float gain = pow(2.0, u_exposure);
  vec3 wb = vec3(exp(0.3 * u_temperature), exp(-0.25 * u_tint), exp(-0.3 * u_temperature));
  vec3 v;
  for (int i = 0; i < 3; i++) {
    float linear = toLinear(rgb[i]) * gain * wb[i];
    v[i] = toSrgb(max(linear, 0.0));
  }
  // 2. Shadows / highlights.
  float l = dot(v, LUMA);
  float ws = pow(clamp(1.0 - l / 0.6, 0.0, 1.0), 2.0);
  float wh = pow(clamp((l - 0.4) / 0.6, 0.0, 1.0), 2.0);
  v += 0.3 * (u_shadows * ws + u_highlights * wh);
  // 3. Contrast.
  v = (v - 0.5) * pow(2.0, u_contrast) + 0.5;
  // 4. Saturation, then vibrance.
  l = dot(v, LUMA);
  v = l + (v - l) * (1.0 + u_saturation);
  float chroma = max(max(v.r, v.g), v.b) - min(min(v.r, v.g), v.b);
  float vib = 1.0 + u_vibrance * (1.0 - clamp(chroma, 0.0, 1.0));
  l = dot(v, LUMA);
  return clamp(l + (v - l) * vib, 0.0, 1.0);
}

// Straighten: the export rotates around the centre after flipping, so undo it first —
// in pixels, so the turn is round on non-square pictures. Outside the picture: transparent.
vec2 straightUv(vec2 uv, out bool outside) {
  outside = false;
  if (u_angle == 0.0) return uv;
  vec2 size = vec2(textureSize(u_image, 0));
  if (u_rotate == 1 || u_rotate == 3) size = size.yx;
  vec2 p = (uv - 0.5) * size;
  float c = cos(u_angle), s = sin(u_angle);
  vec2 q = vec2(c * p.x + s * p.y, -s * p.x + c * p.y) / size + 0.5;
  outside = any(lessThan(q, vec2(0.0))) || any(greaterThan(q, vec2(1.0)));
  return q;
}

void main() {
  bool outside;
  vec2 straight = straightUv(v_uv, outside);
  if (outside) {
    outColor = vec4(0.0);
    return;
  }
  vec2 uv = sourceUv(straight);
  if (u_bypass) {
    outColor = vec4(texture(u_image, uv).rgb, 1.0);
    return;
  }
  vec3 src = (u_noise > 0.0 || u_colorNoise > 0.0) ? denoised(uv) : texture(u_image, uv).rgb;
  vec3 color = adjust(src);
  if (u_curves) {
    // Look up on the 8-bit value, exactly like the export.
    ivec3 i = ivec3(round(color * 255.0));
    color = vec3(
      texelFetch(u_curve, ivec2(i.r, 0), 0).r,
      texelFetch(u_curve, ivec2(i.g, 0), 0).g,
      texelFetch(u_curve, ivec2(i.b, 0), 0).b);
  }
  outColor = vec4(u_grain > 0.0 ? grain(color, v_uv) : color, 1.0);
}`;

const COLOR_UNIFORMS = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "temperature",
  "tint",
  "saturation",
  "vibrance",
  "noise",
  "colorNoise",
  "grain",
] as const;

export class EditRenderer {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private texture: WebGLTexture;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private curveTexture: WebGLTexture;
  private curves: Curves | null = null;
  private curvesActive = false;
  private hasImage = false;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;

    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader error");
      return shader;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link error");
    this.program = program;
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const pos = gl.getAttribLocation(program, "a_pos");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);

    for (const name of ["u_image", "u_rotate", "u_angle", "u_flip", "u_bypass", "u_curve", "u_curves", ...COLOR_UNIFORMS.map((c) => `u_${c}`)]) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }

    this.curveTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private updateCurves(curves: Curves) {
    if (curves === this.curves) return;
    this.curves = curves;
    this.curvesActive = !curvesAreIdentity(curves);
    if (!this.curvesActive) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveLut(curves));
    gl.activeTexture(gl.TEXTURE0);
  }

  setImage(image: TexImageSource) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    this.hasImage = true;
  }

  render(recipe: EditRecipe, bypass: boolean) {
    if (!this.hasImage) return;
    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.useProgram(this.program);
    this.updateCurves(recipe.curves);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.uniforms.u_image, 0);
    gl.uniform1i(this.uniforms.u_curve, 1);
    gl.uniform1i(this.uniforms.u_curves, this.curvesActive ? 1 : 0);
    gl.uniform1i(this.uniforms.u_rotate, recipe.rotate / 90);
    gl.uniform1f(this.uniforms.u_angle, ((recipe.straighten ?? 0) * Math.PI) / 180);
    gl.uniform2f(this.uniforms.u_flip, recipe.flipH ? 1 : 0, recipe.flipV ? 1 : 0);
    gl.uniform1i(this.uniforms.u_bypass, bypass ? 1 : 0);
    for (const c of COLOR_UNIFORMS) gl.uniform1f(this.uniforms[`u_${c}`], recipe.color[c]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
