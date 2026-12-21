// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// For the tests: a GPU device that draws nothing and remembers what a pass
// was told, for what the subsystems decide on the CPU.

/** The flags of WebGPU the engine names, which Node has none of. */
const flags = {
  GPUBufferUsage: { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
} as const;

export interface FakeBuffer {
  readonly label: string;
  readonly size: number;
  destroyed: boolean;
}

export function makeFakeDevice(): { device: GPUDevice; buffers: FakeBuffer[]; writes: { buffer: FakeBuffer; data: ArrayBuffer }[] } {
  for (const [name, value] of Object.entries(flags)) (globalThis as Record<string, unknown>)[name] ??= value;
  const buffers: FakeBuffer[] = [];
  const writes: { buffer: FakeBuffer; data: ArrayBuffer }[] = [];
  const named = (descriptor: { label?: string }) => ({ ...descriptor });
  const device = {
    createBuffer({ label = "", size }: GPUBufferDescriptor) {
      const bytes = new ArrayBuffer(size);
      const buffer = { label, size, destroyed: false, getMappedRange: () => bytes, unmap: () => undefined, destroy: () => void (buffer.destroyed = true) };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup: named,
    createBindGroupLayout: named,
    createPipelineLayout: named,
    createShaderModule: named,
    createRenderPipeline: named,
    createRenderPipelineAsync: async (descriptor: { label?: string }) => named(descriptor),
    createComputePipeline: named,
    queue: {
      writeBuffer(buffer: FakeBuffer, _offset: number, data: ArrayBuffer | ArrayBufferView, start = 0, count?: number) {
        const view = ArrayBuffer.isView(data) ? data : new Uint8Array(data);
        const stride = (view as Uint8Array).BYTES_PER_ELEMENT ?? 1;
        const from = view.byteOffset + start * stride;
        writes.push({ buffer, data: view.buffer.slice(from, count === undefined ? view.byteOffset + view.byteLength : from + count * stride) as ArrayBuffer });
      },
    },
  };
  return { device: device as unknown as GPUDevice, buffers, writes };
}

/** One indexed draw as a pass was told it. */
export interface RecordedDraw {
  readonly pipeline: string;
  readonly indexBuffer: FakeBuffer;
  readonly indexCount: number;
  readonly instanceCount: number;
  readonly dynamicOffset: number | undefined;
}

export function makeFakePass(): { pass: GPURenderPassEncoder; draws: RecordedDraw[] } {
  const draws: RecordedDraw[] = [];
  let pipeline = "";
  let indexBuffer: FakeBuffer | undefined;
  let dynamicOffset: number | undefined;
  const pass = {
    setPipeline: (p: { label: string }) => void (pipeline = p.label),
    setBindGroup: (_index: number, _group: unknown, offsets?: number[]) => {
      if (offsets !== undefined) dynamicOffset = offsets[0];
    },
    setVertexBuffer: () => undefined,
    setIndexBuffer: (buffer: FakeBuffer) => void (indexBuffer = buffer),
    setStencilReference: () => undefined,
    drawIndexed: (indexCount: number, instanceCount = 1) => void draws.push({ pipeline, indexBuffer: indexBuffer!, indexCount, instanceCount, dynamicOffset }),
  };
  return { pass: pass as unknown as GPURenderPassEncoder, draws };
}
