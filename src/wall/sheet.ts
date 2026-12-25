import type { Loan, Program } from "../stage/painter";
import { TILE_H, TILE_W } from "../stage/tile";
import type { Camera } from "./camera";
import { type Grid, PX, PY } from "./layout";

const ACROSS = 12;

/**
 * The wall has no elements. For every pixel this works out which tile it falls in, so a wall without
 * edges costs the same as a single picture. One large texture holds all the pictures, and a tiny one
 * says which of them hangs where, and how far it has faded in.
 */
const WALL = `precision highp float;
varying vec2 v; // 0-1 from the top left
uniform sampler2D sheet, hung, sharp;
uniform vec2 view, cam, focus, grid, across, crop;
uniform float s, ratio, bend, hires, open;
uniform vec3 sel, old, shade, ring;
const vec2 P = vec2(${PX.toFixed(4)}, ${PY.toFixed(4)}), T = vec2(1., .5625);
vec3 picture(vec2 corner, vec2 t) {
  vec2 rim = vec2(.5 / ${TILE_W}., .5 / ${TILE_H}.);
  return texture2D(sheet, (corner + clamp(t, rim, 1. - rim)) / across).rgb;
}
void main() {
  vec2 n = v - .5;
  float shape = view.x / view.y;
  float far = dot(n * vec2(shape, 1.), n * vec2(shape, 1.)) * 4. / (shape * shape + 1.);
  float curve = 1. + bend * far;
  vec2 w = cam + n * view / s * curve;
  float row = floor(w.y / P.y), over = mod(row, 2.) * .5 * P.x;
  vec2 cell = vec2(floor((w.x - over) / P.x), row);
  float mark = (distance(cell, sel.xy) < .5 ? sel.z : 0.) + (distance(cell, old.xy) < .5 ? old.z : 0.);
  vec2 q = (vec2(w.x - over, w.y) - (cell + .5) * P) / (1. + .045 * mark * open);

  // Rounded corners, and a pixel of softness at the edge.
  float px = curve / (s * ratio), round = .036;
  vec2 d = abs(q) - T * .5 + round;
  float edge = length(max(d, 0.)) + min(max(d.x, d.y), 0.) - round;
  float inside = 1. - smoothstep(-.8 * px, .8 * px, edge);

  vec4 which = texture2D(hung, (mod(cell, grid) + .5) / grid);
  float tile = floor(which.r * 255. + .5);
  vec2 corner = vec2(mod(tile, across.x), floor(tile / across.x + .001));
  vec2 t = q / T + .5;
  // Drawn much smaller than it is, a picture would shimmer: four looks at it, spread over the pixel.
  vec2 o = vec2(px * .25) / T;
  vec3 c = px * ${TILE_W}. < 1.15 ? picture(corner, t)
    : (picture(corner, t + o) + picture(corner, t - o) + picture(corner, t + vec2(o.x, -o.y)) + picture(corner, t + vec2(-o.x, o.y))) * .25;
  c = mix(shade * 1.9 + .035, c, which.g);
  if (hires > 0. && distance(cell, focus) < .5) c = mix(c, texture2D(sharp, (clamp(t, 0., 1.) - .5) * crop + .5).rgb, hires);
  c *= mix(1., (1. - .42 * far) * (.9 + .2 * mark), open);
  c = mix(c, ring, smoothstep(-3.4 * px * ratio, -2.2 * px * ratio, edge) * mark * open);
  gl_FragColor = vec4(mix(shade * 1.15, c, inside), 1.);
}`;

/** Lays one picture over part of the sheet. */
const PASTE = `precision mediump float;
varying vec2 v;
uniform sampler2D leaf;
void main() { gl_FragColor = vec4(texture2D(leaf, vec2(v.x, 1. - v.y)).rgb, 1.); }`;

export interface Look {
  /** 0–1 of the wall over what was drawn before it, for coming in without movement. */
  over: number;
  /** The full-size picture on the graphics card, how much of it shows, in which cell, and the part of it a tile shows. */
  hires: number;
  focus: readonly [number, number];
  crop: readonly [number, number];
  shade: readonly [number, number, number];
  ring: readonly [number, number, number];
}

/** What has to be compiled before the wall can be drawn. */
export const programs = [WALL, PASTE];

/** The wall's pictures on the graphics card, and drawing with them. It all goes with the context. */
export class Sheet {
  private readonly wall: Program;
  private readonly paste: Program;
  private readonly sheet: WebGLTexture;
  private readonly hung: WebGLTexture;
  private readonly leaf: WebGLTexture;
  private readonly leafTarget: WebGLFramebuffer;
  private readonly down: number;
  private readonly table: Uint8Array;

  /** Null where a sheet this size doesn't fit. */
  static make(loan: Loan, grid: Grid): Sheet | null {
    const { gl } = loan;
    const down = Math.ceil((grid.cols * grid.rows) / ACROSS);
    if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < Math.max(ACROSS * TILE_W, down * TILE_H)) return null;
    try {
      return new Sheet(loan, grid, down);
    } catch {
      return null;
    }
  }

  private constructor(private readonly loan: Loan, private readonly grid: Grid, down: number) {
    const { gl } = loan;
    this.down = down;
    this.table = new Uint8Array(grid.cols * grid.rows * 4).fill(255);
    this.wall = loan.program(WALL);
    this.paste = loan.program(PASTE);
    gl.activeTexture(gl.TEXTURE2);
    this.sheet = loan.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ACROSS * TILE_W, down * TILE_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.leafTarget = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.leafTarget);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sheet, 0);
    gl.activeTexture(gl.TEXTURE3);
    this.hung = loan.texture();
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0);
    this.leaf = loan.texture();
  }

  private corner = (title: number): [number, number] => [(title % ACROSS) * TILE_W, Math.floor(title / ACROSS) * TILE_H];

  put(title: number, image: ImageBitmap) {
    const { gl } = this.loan;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.sheet);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, ...this.corner(title), gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** The next picture for `lay`. */
  pick(image: ImageBitmap) {
    const { gl } = this.loan;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.leaf);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  }
  /** Lays a little of it over a tile. A few times in a row and one fades into the other. */
  lay(title: number, much: number) {
    const { gl } = this.loan;
    gl.useProgram(this.paste.id);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.leaf);
    gl.uniform1i(this.paste.at("leaf"), 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.leafTarget);
    gl.viewport(...this.corner(title), TILE_W, TILE_H);
    this.blended(much, () => gl.drawArrays(gl.TRIANGLES, 0, 3));
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
  }

  private blended(much: number, draw: () => void) {
    const { gl } = this.loan;
    if (much >= 1) return draw();
    gl.enable(gl.BLEND);
    gl.blendColor(0, 0, 0, much);
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    draw();
    gl.disable(gl.BLEND);
  }

  /** Which title hangs in each place, and how far it has faded in (0–1). */
  hang(order: Int16Array, shown: Float32Array) {
    const { gl } = this.loan;
    order.forEach((title, slot) => {
      this.table[slot * 4] = title;
      this.table[slot * 4 + 1] = shown[title] * 255;
    });
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.hung);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.grid.cols, this.grid.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.table);
    gl.activeTexture(gl.TEXTURE0);
  }

  draw(target: WebGLFramebuffer, cam: Camera, look: Look) {
    const { gl } = this.loan;
    const { at } = this.wall;
    const { cols, rows } = this.grid;
    gl.useProgram(this.wall.id);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    ([["sheet", this.sheet], ["hung", this.hung], ["sharp", this.loan.art()]] as const).forEach(([name, texture], i) => {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(at(name), i + 1);
    });
    // Numbers on the graphics card get coarse far from 0. The wall repeats, so it can be drawn from its start.
    const c0 = Math.floor(cam.x / (cols * PX)) * cols;
    const r0 = Math.floor(cam.y / (rows * PY)) * rows;
    gl.uniform2f(at("view"), cam.w, cam.h);
    gl.uniform1f(at("ratio"), gl.drawingBufferWidth / cam.w);
    gl.uniform2f(at("cam"), cam.x - c0 * PX, cam.y - r0 * PY);
    gl.uniform1f(at("s"), cam.s);
    gl.uniform1f(at("bend"), cam.bend);
    gl.uniform1f(at("open"), cam.open);
    gl.uniform2f(at("grid"), cols, rows);
    gl.uniform2f(at("across"), ACROSS, this.down);
    gl.uniform3f(at("sel"), cam.sel[0] - c0, cam.sel[1] - r0, cam.selA);
    gl.uniform3f(at("old"), cam.old[0] - c0, cam.old[1] - r0, cam.oldA);
    gl.uniform2f(at("focus"), look.focus[0] - c0, look.focus[1] - r0);
    gl.uniform1f(at("hires"), look.hires);
    gl.uniform2f(at("crop"), ...look.crop);
    gl.uniform3f(at("shade"), ...look.shade);
    gl.uniform3f(at("ring"), ...look.ring);
    this.blended(look.over, () => gl.drawArrays(gl.TRIANGLES, 0, 3));
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Gives its memory back while the picture stays. */
  dispose() {
    const { gl } = this.loan;
    [this.sheet, this.hung, this.leaf].forEach((t) => gl.deleteTexture(t));
    gl.deleteFramebuffer(this.leafTarget);
    [this.wall, this.paste].forEach((p) => gl.deleteProgram(p.id));
  }
}
