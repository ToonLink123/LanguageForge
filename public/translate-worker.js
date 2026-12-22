// Built with PLaMo: PLaMo 3 Translate 0.8B (Preferred Networks) on WebGPU, 4-bit weights
// and 16-bit floats. The files are listed in modelcache.js.
import { ort } from './ort.js';
import { MT_CACHE, PLAMO_FILES, acceptCachePort, loadModelFile } from './modelcache.js';
import { PlamoTokenizer } from './plamo-tokenizer.js';

const LAYERS = 16;
const HEAD_DIM = 128;
const CONTEXT = 2048; // tokens, prompt and translation together: the conversion's limit

let loading = null; // promise of { session, tokenizer, past, present }
let queue = Promise.resolve();

async function load(id) {
  const file = (url) => loadModelFile(MT_CACHE, url, (p) => self.postMessage({ ...p, type: 'progress', id }));
  const [graph, weights, vocab] = await Promise.all([PLAMO_FILES.graph, PLAMO_FILES.weights, PLAMO_FILES.vocab].map(file));
  const session = await ort.InferenceSession.create(graph, {
    executionProviders: ['webgpu'],
    externalData: [{ path: 'model_q4f16.onnx_data', data: new Uint8Array(weights) }],
    logSeverityLevel: 3,
  });
  const device = await ort.env.webgpu.device;
  device.lost.then(({ message }) => self.postMessage({ type: 'lost', error: `The graphics card was reset: ${message}` }));
  // One attention cache for every translation: the model reads and extends it in place on the GPU.
  const dims = [1, 1, CONTEXT, HEAD_DIM];
  const past = {};
  const present = {};
  for (let i = 0; i < LAYERS; i++) {
    for (const part of ['key', 'value']) {
      const buffer = device.createBuffer({
        size: CONTEXT * HEAD_DIM * 2,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      const tensor = ort.Tensor.fromGpuBuffer(buffer, { dataType: 'float16', dims });
      past[`past_key_values.${i}.${part}`] = tensor;
      present[`present.${i}.${part}`] = tensor;
    }
  }
  return { session, tokenizer: new PlamoTokenizer(new TextDecoder().decode(vocab)), past, present };
}

/** The prompt format the model was trained on (PFML3): control tokens around the source text. */
function prompt(tokenizer, { src, tgt, text }) {
  const t = (name) => tokenizer.special(name);
  const s = (str) => tokenizer.encode(str);
  const lang = (code) => [t('key'), ...s('lang'), t('val'), ...s(code)];
  return [
    t('bos'), t('tag'), ...s('dataset'), t('msg'), ...s('translation'),
    t('tag'), ...s('input'), ...lang(src), t('msg'), ...s(text),
    t('tag'), ...s('output'), ...lang(tgt), t('msg'),
  ];
}

function argmax(a) {
  let best = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[best]) best = i;
  return best;
}

async function translate({ session, tokenizer, past, present }, job) {
  let input = prompt(tokenizer, job);
  // A looping model would run to the cap. Scripts the vocabulary spells in bytes (Hangul) take
  // several tokens per character, so leave them room.
  const cap = Math.min(CONTEXT - input.length, 64 + job.text.length * 8);
  if (cap < 64) throw new Error('This block of text is too long to translate');
  const stop = [tokenizer.special('tag'), tokenizer.special('bos')];
  const out = [];
  let length = 0;
  while (out.length < cap) {
    length += input.length;
    const { logits } = await session.run({
      ...past,
      input_ids: new ort.Tensor('int64', BigInt64Array.from(input, BigInt), [1, input.length]),
      seqlens_k: new ort.Tensor('int32', [length - 1], [1]),
      total_sequence_length: new ort.Tensor('int32', [length], []),
    }, { ...present, logits: null });
    const next = argmax(logits.data);
    if (stop.includes(next)) break;
    out.push(next);
    input = [next];
  }
  return tokenizer.decode(out).trim();
}

async function handle(data) {
  const { id } = data;
  try {
    loading ??= load(id).catch((e) => { loading = null; throw e; });
    const model = await loading;
    self.postMessage({ id, result: data.type === 'load' ? true : await translate(model, data) });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
}

// One attention cache, so one translation at a time.
self.onmessage = ({ data }) => {
  if (data.type === 'cache-port') return acceptCachePort(data.port); // shared model cache (see modelcache.js)
  queue = queue.then(() => handle(data));
};
