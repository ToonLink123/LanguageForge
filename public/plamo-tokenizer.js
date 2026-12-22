// PLaMo 3's tokenizer (a unigram model), read from the vocabulary file its makers publish:
// one [token, score, type] per line. Gives the same ids as their tokenization_plamo.py.
const UNKNOWN_COST = 1e7; // a character outside the vocabulary: spelled out as UTF-8 bytes
// Hard token breaks around runs of spaces and repeated characters, as the model was trained with.
const RUNS = /((.)\2{3,}| {2,})/gu;

export class PlamoTokenizer {
  constructor(jsonl) {
    this.ids = new Map(); // every token -> id
    this.costs = new Map(); // tokens that may be matched in text -> cost
    this.bytes = new Array(256);
    this.pieces = []; // id -> text, or one byte
    this.maxLen = 1;
    for (const line of jsonl.split('\n')) {
      if (!line.trim()) continue;
      const [token, score, type] = JSON.parse(line);
      const id = this.pieces.length;
      this.ids.set(token, id);
      if (type === 'BYTE') {
        const byte = parseInt(token.slice(3, 5), 16);
        this.bytes[byte] = id;
        this.pieces.push(byte);
        continue;
      }
      this.pieces.push(token);
      if (type !== 'NORMAL') continue; // control tokens never come from text
      this.costs.set(token, -Math.round(score * 1e4));
      this.maxLen = Math.max(this.maxLen, [...token].length);
    }
  }

  /** The id of a control token, e.g. special('tag') for <|plamo:tag|>. */
  special(name) {
    const id = this.ids.get(`<|plamo:${name}|>`);
    if (id === undefined) throw new Error(`The translation model has no ${name} token`);
    return id;
  }

  encode(text) {
    return text.split(RUNS).flatMap((part, i) => (i % 3 === 2 || !part ? [] : this.encodePart(part))); // i % 3 === 2: the repeated character alone
  }

  encodePart(text) {
    const chars = [...text];
    const n = chars.length;
    const cost = new Float64Array(n + 1);
    const step = new Int32Array(n); // length of the best token at i; 0 = spell out in bytes
    for (let i = n - 1; i >= 0; i--) {
      cost[i] = Infinity;
      const lens = Math.min(this.maxLen, n - i);
      const pieces = [];
      let piece = '';
      for (let l = 1; l <= lens; l++) pieces.push((piece += chars[i + l - 1]));
      for (let l = lens; l >= 1; l--) { // longest first: it wins ties
        const c = this.costs.get(pieces[l - 1]);
        if (c !== undefined && cost[i + l] + c < cost[i]) { cost[i] = cost[i + l] + c; step[i] = l; }
      }
      if (cost[i + 1] + UNKNOWN_COST < cost[i]) { cost[i] = cost[i + 1] + UNKNOWN_COST; step[i] = 0; }
    }
    const out = [];
    for (let i = 0; i < n; i += step[i] || 1) {
      if (step[i]) out.push(this.ids.get(chars.slice(i, i + step[i]).join('')));
      else for (const b of new TextEncoder().encode(chars[i])) out.push(this.bytes[b]);
    }
    return out;
  }

  decode(ids) {
    const enc = new TextEncoder();
    const bytes = ids.flatMap((id) => {
      const p = this.pieces[id];
      return typeof p === 'number' ? [p] : [...enc.encode(p)];
    });
    return new TextDecoder().decode(new Uint8Array(bytes));
  }
}
