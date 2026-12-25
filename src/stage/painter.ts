import type { Frame } from "./framing";

/** One moment of the picture, in the terms the shader needs. Positions run 0–1, from the top left. */
export interface Scene {
  /** The window's size in the same pixels as the frame's. */
  window: [number, number];
  frame: Frame;
  focusY: number;
  /** 0–1: how far the new picture has come in. */
  arrival: number;
  /** A plain cross-fade: no front of light, no movement. */
  soft: boolean;
  /** Where the light starts, and which way the row moved (-1, 0, 1). */
  from: [number, number];
  way: number;
  zoom: number;
  drift: [number, number];
  /** The shade behind words: colour, strength beside them, and 0–1 of it taken away. */
  shade: [number, number, number];
  veil: number;
  lift: number;
  /** Words sit beside the picture (1) or under it (0), start this far down and reach this far across. */
  beside: number;
  wordsTop: number;
  wordsRight: number;
  /** From where to where, going down, the picture disappears into the shade. */
  fade: [number, number];
}

const VERTEX = "attribute vec2 p;varying vec2 v;void main(){v=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}";

const HEAD = `precision highp float;
varying vec2 v; // 0-1 from the top left
float ease(float a, float b, float x) { x = clamp((x - a) / (b - a), 0., 1.); return x * x * (3. - 2. * x); }
`;

/**
 * The new picture over what was on screen before it. It travels out from the chosen card as a front of
 * light that bends what it passes; behind the front, bright parts fill in before the shadows do.
 */
const PICTURE = `${HEAD}
uniform sampler2D before, picture;
uniform vec2 view, size, focus, drift, from;
uniform float t, way, zoom, span, reach, lively;
void main() {
  float late = 1. - pow(1. - t, 3.);
  float shape = view.x / view.y;
  vec2 away = (v - from) * vec2(shape, 1.);
  float front = (1. - pow(1. - t, 1.7)) * 2.05 + .1 - length(away) / reach * 1.25;
  float ring = t < 1. ? exp(-pow((front - .24) * 6., 2.)) * lively : 0.;
  vec2 bend = normalize(away + 1e-4) * vec2(1. / shape, 1.) * ring * .03;

  vec2 area = vec2(view.x, view.y * span);
  vec2 uv = vec2(v.x, v.y / span);
  vec2 at = (uv - focus) * area / (size * zoom) + focus + drift + vec2(way * lively * (1. - late) * .05, 0.) + bend;
  // Past the end of a picture that takes only part of the height, its last line would run on as stripes.
  float inside = 1. - step(span, .999) * ease(span - .12, span - .01, v.y);
  vec3 now = texture2D(picture, clamp(at, 0., 1.)).rgb * inside;
  vec3 was = texture2D(before, vec2(v.x - way * lively * late * .03, 1. - v.y) - vec2(bend.x, -bend.y)).rgb;

  float bright = dot(now, vec3(.2126, .7152, .0722));
  float lit = mix(smoothstep(0., 1., t), smoothstep(0., .5, front - (1. - bright) * .3), lively);
  gl_FragColor = vec4(mix(was, now, lit) + (now * .7 + .07) * ring * .75 * (1. - t), 1.);
}`;

/**
 * The shade that keeps words readable. It multiplies, so a sun turns amber under it and not grey; a
 * little noise keeps dark skies from showing bands.
 */
const VEIL = `${HEAD}
uniform sampler2D before;
uniform vec3 shade;
uniform vec2 fade;
uniform float veil, lift, beside, top, right;
void main() {
  vec3 c = texture2D(before, vec2(v.x, 1. - v.y)).rgb;
  float below = ease(fade.x, fade.y, v.y);
  float side = beside * veil * .96 * (1. - ease(right * .72, right * 1.5, v.x)) * (.5 + .5 * ease(top - .26, top, v.y));
  float bar = (.6 + .14 * beside) * (1. - ease(.03, .16, v.y));
  float a = (1. - (1. - below) * (1. - side) * (1. - bar)) * (1. - lift);
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5;
  gl_FragColor = vec4(c * mix(vec3(1.), shade, a) + shade * a * .55 + grain / 255., 1.);
}`;

export interface Program {
  id: WebGLProgram;
  at: (name: string) => WebGLUniformLocation | null;
}

/** What a guest draws with (see `Guest` in stage.ts). It is good until the context goes. */
export interface Loan {
  gl: WebGLRenderingContext;
  program: (fragment: string) => Program;
  /** A new texture, bound to the active unit. */
  texture: () => WebGLTexture;
  /** The full-size picture that was hung last. */
  art: () => WebGLTexture;
}

/** The part of a scene the shade behind the words needs. */
type Shade = Pick<Scene, "shade" | "fade" | "veil" | "lift" | "beside" | "wordsTop" | "wordsRight">;

/** Draws the stage on the graphics card. Everything it owns goes with the context. */
export class Painter {
  private readonly gl: WebGLRenderingContext;
  private readonly picture: Program;
  private readonly veil: Program;
  private readonly art: WebGLTexture;
  private readonly started = new Map<string, WebGLProgram>();
  /** What is being drawn, and what was on screen when the picture last changed. */
  private front: { tex: WebGLTexture; fb: WebGLFramebuffer };
  private rear: { tex: WebGLTexture; fb: WebGLFramebuffer };
  private w = 0;
  private h = 0;

  /** Null when there is no graphics card to draw with; a software one would take the whole processor. */
  static make(canvas: HTMLCanvasElement): Painter | null {
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, failIfMajorPerformanceCaveat: true });
    if (!gl || gl.isContextLost()) return null;
    try {
      return new Painter(gl);
    } catch {
      return null;
    }
  }

  private constructor(gl: WebGLRenderingContext) {
    this.gl = gl;
    this.picture = this.program(PICTURE);
    this.veil = this.program(VEIL);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.art = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    const target = () => ({ tex: this.texture(), fb: gl.createFramebuffer()! });
    this.front = target();
    this.rear = target();
  }

  /** The card compiles by itself; only asking whether it is done holds up the page. */
  prepare(fragment: string) {
    if (!this.started.has(fragment)) this.started.set(fragment, this.compile(fragment));
  }

  private compile(fragment: string): WebGLProgram {
    const gl = this.gl;
    const id = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      gl.attachShader(id, s);
    }
    gl.bindAttribLocation(id, 0, "p");
    gl.linkProgram(id);
    return id;
  }

  private program(fragment: string): Program {
    const gl = this.gl;
    const id = this.started.get(fragment) ?? this.compile(fragment);
    this.started.delete(fragment);
    if (!gl.getProgramParameter(id, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(id) ?? "stage shader");
    const found = new Map<string, WebGLUniformLocation | null>();
    return {
      id,
      at: (name) => {
        if (!found.has(name)) found.set(name, gl.getUniformLocation(id, name));
        return found.get(name)!;
      },
    };
  }

  private texture(): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  resize(w: number, h: number) {
    if (w === this.w && h === this.h) return;
    const gl = this.gl;
    this.w = w;
    this.h = h;
    for (const { tex, fb } of [this.front, this.rear]) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, w, h, 0, gl.RGB, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.viewport(0, 0, w, h);
  }

  /** What is on screen right now becomes what the next change comes in over. */
  keep() {
    [this.front, this.rear] = [this.rear, this.front];
  }

  /** Puts a new picture up, over what is on screen. */
  hang(image: ImageBitmap) {
    this.keep();
    this.load(image);
  }

  load(image: ImageBitmap) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.art);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  }

  lend(): Loan {
    return { gl: this.gl, program: (f) => this.program(f), texture: () => this.texture(), art: () => this.art };
  }

  /** Someone else's drawing in the picture's place. */
  paintGuest(draw: (target: WebGLFramebuffer) => void, s: Shade) {
    draw(this.front.fb);
    this.shadeOver(s);
  }

  paint(s: Scene) {
    const gl = this.gl;
    const shape = this.w / this.h;
    const reach = Math.max(...[[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => Math.hypot((x - s.from[0]) * shape, y - s.from[1])));
    const { at } = this.picture;
    gl.useProgram(this.picture.id);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.art);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.rear.tex);
    gl.uniform1i(at("before"), 0);
    gl.uniform1i(at("picture"), 1);
    gl.uniform2f(at("view"), ...s.window);
    gl.uniform2f(at("size"), s.frame.w, s.frame.h);
    gl.uniform2f(at("focus"), s.frame.focus, s.focusY);
    gl.uniform2f(at("drift"), ...s.drift);
    gl.uniform2f(at("from"), ...s.from);
    gl.uniform1f(at("t"), s.arrival);
    gl.uniform1f(at("way"), s.way);
    gl.uniform1f(at("zoom"), s.zoom);
    gl.uniform1f(at("span"), s.frame.span);
    gl.uniform1f(at("reach"), reach);
    gl.uniform1f(at("lively"), s.soft ? 0 : 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.front.fb);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.shadeOver(s);
  }

  private shadeOver(s: Shade) {
    const gl = this.gl;
    const { at } = this.veil;
    gl.useProgram(this.veil.id);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.front.tex);
    gl.uniform1i(at("before"), 0);
    gl.uniform3f(at("shade"), ...s.shade);
    gl.uniform2f(at("fade"), ...s.fade);
    gl.uniform1f(at("veil"), s.veil);
    gl.uniform1f(at("lift"), s.lift);
    gl.uniform1f(at("beside"), s.beside);
    gl.uniform1f(at("top"), s.wordsTop);
    gl.uniform1f(at("right"), s.wordsRight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Gives the memory back now, not when the page's garbage is next collected. */
  dispose() {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
