/// <reference types="@webgpu/types" />
/**
 * The upscaler's picture pipeline on WebGPU, at two levels:
 *
 * - light: enlarge along the edges straight to the screen's size, then sharpen;
 * - full: a small network works out what plain enlarging would lose, and that is added on the way to the
 *   screen's size; then sharpen.
 *
 * Shaders compile once per graphics device and off the main thread, so a resize or a step between levels
 * never stops the film to compile.
 */
import { EASU, FULLSCREEN, RCAS } from "./shaders";

export type Level = "light" | "full";
export interface Size {
  width: number;
  height: number;
}

/** How a mode sharpens (see RCAS). */
export interface Sharpness {
  strength: number;
  /** Local contrast (0..1) under which nothing is sharpened. */
  floor: number;
}

export interface Chain {
  level: Level;
  /** Record one frame, from the input texture to `target`. */
  draw(enc: GPUCommandEncoder, target: GPUTextureView): void;
  /** Free everything the chain made. The input texture is the caller's. */
  destroy(): void;
}

/** Between passes: ten bits a colour is finer than the video, at half the memory of half-floats. */
const BETWEEN: GPUTextureFormat = "rgb10a2unorm";

type Pass = "easu" | "enlarge" | "sharpen";

export class UpscaleKit {
  private readonly sampler: GPUSampler;
  private readonly passes = new Map<Pass, GPURenderPipeline>();
  private layers: GPUComputePipeline[] = [];
  private readonly compiling: Partial<Record<Level, Promise<void>>> = {};
  private readonly compiled = new Set<Level>();
  /** The network runs in 16-bit numbers, where the chip has them: about half the work. */
  private half: boolean;

  constructor(
    private readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
  ) {
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.half = device.features.has("shader-f16");
  }

  /** Whether the full level is the cheaper kind (see fullCost). */
  get halfPrecision(): boolean {
    return this.half;
  }

  isReady(level: Level): boolean {
    return this.compiled.has(level);
  }

  /** Compile a level's shaders. A failure is remembered: the same driver would fail the same way again. */
  ready(level: Level): Promise<void> {
    return (this.compiling[level] ??= (level === "light" ? this.compileLight() : this.compileFull()).then(() => {
      this.compiled.add(level);
    }));
  }

  private async compilePass(name: Pass, code: string, format: GPUTextureFormat): Promise<void> {
    const module = this.device.createShaderModule({ label: `upscale ${name}`, code: FULLSCREEN + code });
    this.passes.set(
      name,
      await this.device.createRenderPipelineAsync({
        label: `upscale ${name}`,
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      }),
    );
  }

  private async compileLight(): Promise<void> {
    await Promise.all([this.compilePass("easu", EASU, BETWEEN), this.compilePass("sharpen", RCAS, this.format)]);
  }

  private async compileFull(): Promise<void> {
    const net = await import("./doubler");
    const layers = (half: boolean) =>
      Promise.all(
        Array.from({ length: net.LAYERS + 1 }, (_, i) =>
          this.device.createComputePipelineAsync({
            label: `upscale layer ${i}`,
            layout: "auto",
            compute: { module: this.device.createShaderModule({ label: `upscale layer ${i}`, code: net.layerShader(i, half) }), entryPoint: "main" },
          }),
        ),
      );
    const network = layers(this.half).catch((err) => {
      if (!this.half) throw err;
      // A driver that offers 16-bit numbers and then can't compile them still has the usual ones.
      this.half = false;
      return layers(false);
    });
    [this.layers] = await Promise.all([network, this.compilePass("enlarge", net.ENLARGE, BETWEEN), this.ready("light")]);
  }

  /** Build the passes that take `input` to a picture of `target` size. The level's shaders must be ready. */
  build(input: GPUTexture, target: Size, level: Level, sharpness: Sharpness): Chain {
    const { device } = this;
    const textures: GPUTexture[] = [];
    const steps: ((enc: GPUCommandEncoder) => void)[] = [];
    const amount = device.createBuffer({ label: "upscale sharpness", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(amount, 0, new Float32Array([sharpness.strength, sharpness.floor, 0, 0]));

    const texture = (size: Size, format: GPUTextureFormat, usage: number) => {
      const t = device.createTexture({ size: [size.width, size.height, 1], format, usage: usage | GPUTextureUsage.TEXTURE_BINDING });
      textures.push(t);
      return t;
    };
    /** A pass that draws into the texture (or the screen) it is given when it runs. */
    const drawing = (name: Pass, resources: GPUBindingResource[]) => {
      const pipeline = this.passes.get(name);
      if (!pipeline) throw new Error(`Upscaler pass "${name}" isn't compiled`);
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })),
      });
      return (enc: GPUCommandEncoder, view: GPUTextureView) => {
        const pass = enc.beginRenderPass({ colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
      };
    };
    const into = (name: Pass, resources: GPUBindingResource[], size: Size): GPUTexture => {
      const out = texture(size, BETWEEN, GPUTextureUsage.RENDER_ATTACHMENT);
      const view = out.createView();
      const draw = drawing(name, resources);
      steps.push((enc) => draw(enc, view));
      return out;
    };

    const picture =
      level === "full"
        ? into("enlarge", [input.createView(), this.sampler, this.network(input, texture, steps).createView()], target)
        : into("easu", [input.createView()], target);
    const finish = drawing("sharpen", [picture.createView(), { buffer: amount }]);

    return {
      level,
      draw(enc, view) {
        for (const step of steps) step(enc);
        finish(enc, view);
      },
      destroy() {
        for (const t of textures) t.destroy();
        amount.destroy();
      },
    };
  }

  /** The network's layers. Returns the texture with what it adds: four new pixels in each of its own. */
  private network(input: GPUTexture, texture: (size: Size, format: GPUTextureFormat, usage: number) => GPUTexture, steps: ((enc: GPUCommandEncoder) => void)[]): GPUTexture {
    const size = { width: input.width, height: input.height };
    const outputs: GPUTexture[] = [];
    this.layers.forEach((pipeline, i) => {
      const reads = i === 0 ? [input] : i === this.layers.length - 1 ? [...outputs] : [outputs[i - 1]];
      const out = texture(size, "rgba16float", GPUTextureUsage.STORAGE_BINDING);
      const group = this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [...reads, out].map((t, binding) => ({ binding, resource: t.createView() })),
      });
      outputs.push(out);
      steps.push((enc) => {
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(size.width / 8), Math.ceil(size.height / 8));
        pass.end();
      });
    });
    return outputs[outputs.length - 1];
  }
}
