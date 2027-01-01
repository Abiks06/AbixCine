/**
 * The shaders every level of the upscaler uses: enlarging along edges, then careful sharpening.
 *
 * EASU and RCAS are written from AMD FidelityFX Super Resolution 1.0
 * (https://github.com/GPUOpen-Effects/FidelityFX-FSR), which is under the MIT licence:
 *
 * Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * including without limitation the rights to use, copy, modify, merge, publish, distribute,
 * sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
 * NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
 * OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

/** One triangle that covers the whole target. `uv` runs 0..1 from the top left. */
export const FULLSCREEN = /* wgsl */ `
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  var o: Out;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, 1.0 - (p[i].y + 1.0) * 0.5);
  return o;
}`;

const READ = /* wgsl */ `
fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
fn at(p: vec2i) -> vec3f {
  return textureLoad(tex, clamp(p, vec2i(0), vec2i(textureDimensions(tex)) - 1), 0).rgb;
}`;

/**
 * Edge-adaptive enlarging to any size. A 12-tap kernel is turned along the local edge and stretched
 * with its strength; the result stays between the four nearest pixels, so edges can't ring.
 */
export const EASU = /* wgsl */ `
@group(0) @binding(0) var tex: texture_2d<f32>;
${READ}
struct Edge { dir: vec2f, len: f32 };
/** One corner's share of the edge direction and strength. a: above, b: left, c: middle, d: right, e: below. */
fn corner(s: Edge, w: f32, a: f32, b: f32, c: f32, d: f32, e: f32) -> Edge {
  let dx = d - b;
  let dy = e - a;
  let lx = clamp(abs(dx) / max(max(abs(d - c), abs(c - b)), 1e-5), 0.0, 1.0);
  let ly = clamp(abs(dy) / max(max(abs(e - c), abs(c - a)), 1e-5), 0.0, 1.0);
  return Edge(s.dir + vec2f(dx, dy) * w, s.len + (lx * lx + ly * ly) * w);
}
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let p = uv * vec2f(textureDimensions(tex)) - 0.5;
  let base = floor(p);
  let f = p - base;
  let i = vec2i(base);
  //      c1 c2
  //   c3 c4 c5 c6
  //   c7 c8 c9 c10
  //      c11 c12
  let c1 = at(i + vec2i(0, -1)); let c2 = at(i + vec2i(1, -1));
  let c3 = at(i + vec2i(-1, 0)); let c4 = at(i); let c5 = at(i + vec2i(1, 0)); let c6 = at(i + vec2i(2, 0));
  let c7 = at(i + vec2i(-1, 1)); let c8 = at(i + vec2i(0, 1)); let c9 = at(i + vec2i(1, 1)); let c10 = at(i + vec2i(2, 1));
  let c11 = at(i + vec2i(0, 2)); let c12 = at(i + vec2i(1, 2));
  let l4 = luma(c4); let l5 = luma(c5); let l8 = luma(c8); let l9 = luma(c9);

  var s = Edge(vec2f(0.0), 0.0);
  s = corner(s, (1.0 - f.x) * (1.0 - f.y), luma(c1), luma(c3), l4, l5, l8);
  s = corner(s, f.x * (1.0 - f.y), luma(c2), l4, l5, luma(c6), l9);
  s = corner(s, (1.0 - f.x) * f.y, l4, luma(c7), l8, l9, luma(c11));
  s = corner(s, f.x * f.y, l5, l8, l9, luma(c10), luma(c12));

  let d2 = dot(s.dir, s.dir);
  var dir = vec2f(1.0, 0.0);
  if (d2 >= 1.0 / 32768.0) { dir = s.dir / sqrt(d2); }
  let len = (s.len * 0.5) * (s.len * 0.5);
  let stretch = 1.0 / max(abs(dir.x), abs(dir.y));
  let scale = vec2f(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
  let lobe = 0.5 + ((0.25 - 0.04) - 0.5) * len;
  let clip = 1.0 / lobe;

  let cols = array<vec3f, 12>(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12);
  let offs = array<vec2f, 12>(
    vec2f(0.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 0.0), vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(2.0, 0.0),
    vec2f(-1.0, 1.0), vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, 2.0), vec2f(1.0, 2.0));
  var sum = vec3f(0.0);
  var weight = 0.0;
  for (var k = 0; k < 12; k++) {
    let o = offs[k] - f;
    let v = vec2f(dot(o, dir), dot(o, vec2f(-dir.y, dir.x))) * scale;
    let r2 = min(dot(v, v), clip);
    var wb = 0.4 * r2 - 1.0;
    var wa = lobe * r2 - 1.0;
    wb = 25.0 / 16.0 * wb * wb - 9.0 / 16.0;
    wa = wa * wa;
    sum += cols[k] * (wb * wa);
    weight += wb * wa;
  }
  let lo = min(min(c4, c5), min(c8, c9));
  let hi = max(max(c4, c5), max(c8, c9));
  return vec4f(clamp(sum / weight, lo, hi), 1.0);
}`;

/**
 * Contrast-adaptive sharpening. `x`: strength 0..1. `y`: where the local contrast is below this, the
 * picture is left alone, so film grain and the blocks of a compressed stream aren't brought out.
 */
export const RCAS = /* wgsl */ `
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> amount: vec4f;
${READ}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let i = vec2i(pos.xy);
  let b = at(i + vec2i(0, -1));
  let d = at(i + vec2i(-1, 0));
  let e = at(i);
  let f = at(i + vec2i(1, 0));
  let h = at(i + vec2i(0, 1));
  let mn = min(min(b, d), min(f, h));
  let mx = max(max(b, d), max(f, h));
  // The strongest sharpening that can't push any channel out of range.
  let down = min(mn, e) / (4.0 * max(mx, vec3f(1e-4)));
  let up = (1.0 - max(mx, e)) / min(4.0 * mn - 4.0, vec3f(-1e-4));
  let room = max(-down, up);
  var lobe = max(-0.1875, min(max(room.r, max(room.g, room.b)), 0.0)) * amount.x;
  let bl = luma(b); let dl = luma(d); let el = luma(e); let fl = luma(f); let hl = luma(h);
  let range = max(max(max(bl, dl), max(fl, hl)), el) - min(min(min(bl, dl), min(fl, hl)), el);
  // A lone bright or dark pixel is noise more often than detail.
  lobe *= 1.0 - 0.5 * clamp(abs(0.25 * (bl + dl + fl + hl) - el) / max(range, 1e-4), 0.0, 1.0);
  lobe *= smoothstep(amount.y * 0.4, amount.y, range);
  return vec4f((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0), 1.0);
}`;
