export class CoreError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

export interface Core {
  call<T = unknown>(fn: string, input: unknown): T;
}

interface CoreExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  pc_alloc(len: number): number;
  pc_free(ptr: number, len: number): void;
  pc_call(namePtr: number, nameLen: number, inputPtr: number, inputLen: number): bigint;
}

type Result<T> = { ok: T } | { err: { code: string; message: string } };

export function createCore(module: WebAssembly.Module): Core {
  const wasm = new WebAssembly.Instance(module).exports as CoreExports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  return {
    call<T>(fn: string, input: unknown): T {
      let json: string | undefined;
      try {
        json = JSON.stringify(input);
      } catch (error) {
        throw new CoreError("schema", String(error));
      }
      if (json === undefined) {
        throw new CoreError("schema", "input must be a JSON value");
      }

      const name = encoder.encode(fn);
      const body = encoder.encode(json);
      const allocations: [number, number][] = [];
      try {
        const namePtr = wasm.pc_alloc(name.length) >>> 0;
        allocations.push([namePtr, name.length]);
        const bodyPtr = wasm.pc_alloc(body.length) >>> 0;
        allocations.push([bodyPtr, body.length]);
        const memory = new Uint8Array(wasm.memory.buffer);
        memory.set(name, namePtr);
        memory.set(body, bodyPtr);

        const output = wasm.pc_call(namePtr, name.length, bodyPtr, body.length);
        const outPtr = Number(BigInt.asUintN(32, output >> 32n));
        const outLen = Number(BigInt.asUintN(32, output));
        allocations.push([outPtr, outLen]);
        // pc_call may grow memory and invalidate the earlier view.
        const bytes = new Uint8Array(wasm.memory.buffer, outPtr, outLen);
        const result = JSON.parse(decoder.decode(bytes)) as Result<T>;
        if ("err" in result) {
          throw new CoreError(result.err.code, result.err.message);
        }
        return result.ok;
      } catch (error) {
        if (error instanceof CoreError) throw error;
        throw new CoreError("internal", String(error));
      } finally {
        for (const [ptr, len] of allocations) wasm.pc_free(ptr, len);
      }
    },
  };
}
