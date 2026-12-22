// What this browser's graphics card can do for us. Works on the page and in workers.
let probe = null;

/** { gpu, f16 }: a real WebGPU adapter, and 16-bit float support on it (the translation model needs it). */
export function gpuSupport() {
  probe ??= (async () => {
    try {
      const adapter = await navigator.gpu?.requestAdapter();
      const gpu = !!adapter && !adapter.info?.isFallbackAdapter; // a software adapter is slower than WebAssembly
      return { gpu, f16: gpu && adapter.features.has('shader-f16') };
    } catch {
      return { gpu: false, f16: false };
    }
  })();
  return probe;
}
