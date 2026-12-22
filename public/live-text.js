// Live mode: the page's own text (headlines, menus, paragraphs), translated in place. The
// site's text nodes stay where they are and only their contents change, so its layout,
// links and scripts keep working; anything the site rewrites is translated again.
import { LANGS } from './languages.js';

const SKIP = 'script,style,noscript,template,textarea,select,code,pre,svg,math,[contenteditable=""],[contenteditable="true"],[translate="no"],.notranslate,#lens-root';
const INLINE = /^(inline|contents|ruby|ruby-base)$/;
const BREAK = 'br';
const MAX_TAGS = 12; // links in one sentence; beyond that the model loses count
const MAX_CHARS = 1200; // lines of one block translated together
const MARKS = /(<\/?a\d+>|\n)/;

const clean = (s) => s.replace(/\s+/g, ' ');

/**
 * translate(text) resolves the translation, or '' to leave the text alone. onChange() runs
 * after every translated block.
 */
export function createTextLayer({ src, tgt, translate, onChange }) {
  const { script } = LANGS[src];
  const worth = (s) => (script ?? /\p{L}{2}/u).test(s);
  // Chinese, Japanese and Thai don't put spaces between words; most other languages do.
  const spaceless = (l) => !!LANGS[l].cjk || l === 'th';
  const addSpaces = spaceless(src) && !spaceless(tgt);

  // unit = the text of one block of the page, up to the next image, button or nested block:
  // { block, items: [{ nodes, extra, top } | BREAK], nodes: Map(node -> { src, out, shown }), state }
  const units = new Set();
  const unitOf = new WeakMap(); // text node -> unit
  const checked = new WeakMap(); // text node -> its text, when there is nothing to translate in it
  let original = false;
  let running = false;
  let stopped = false;

  const isInline = (el) => INLINE.test(el.ownerDocument.defaultView.getComputedStyle(el).display);
  function blockOf(node) {
    let el = node.parentElement;
    while (el.parentElement && isInline(el)) el = el.parentElement;
    return el;
  }

  /** The text of a block: one flat list of { node, extra } and BREAKs per stretch that reads as a whole. */
  function collect(block) {
    const found = [];
    let run = [];
    const end = () => { if (run.length) found.push(run); run = []; };
    const walk = (parent) => {
      for (const child of parent.childNodes) {
        if (child.nodeType === 3) {
          if (child.nodeValue.trim()) run.push({ node: child, extra: [] });
        } else if (child.nodeType === 1) {
          if (child.tagName === 'BR') run.push(BREAK);
          else if (/^R[TP]$/.test(child.tagName)) run.at(-1)?.extra?.push(...[...child.childNodes].filter((n) => n.nodeType === 3)); // furigana: gone with the characters it explains
          else if (child.matches(SKIP)) end();
          else if (isInline(child)) walk(child);
          else if (child.ownerDocument.defaultView.getComputedStyle(child).display !== 'none') end();
        }
      }
    };
    walk(block);
    end();
    return found.map(group);
  }

  /** Joins neighbouring text nodes that belong to the same link, <b>, <span>… of the sentence. */
  function group(run) {
    const paths = run.map((r) => {
      const path = [];
      if (r !== BREAK) for (let el = r.node.parentElement; el; el = el.parentElement) path.unshift(el);
      return path;
    });
    const [first, ...rest] = paths.filter((p) => p.length);
    let shared = 0; // elements around the whole run say nothing about its parts
    while (first && shared < first.length && rest.every((p) => p[shared] === first[shared])) shared++;
    const items = [];
    run.forEach((r, i) => {
      if (r === BREAK) return void items.push(BREAK);
      const top = paths[i].slice(shared).find((el) => !/^(RUBY|RB)$/.test(el.tagName)) ?? null; // null: the sentence itself
      const last = items.at(-1);
      if (last && last !== BREAK && last.top === top) { last.nodes.push(r.node); last.extra.push(...r.extra); }
      else items.push({ nodes: [r.node], extra: r.extra, top });
    });
    return items;
  }

  function add(block, items) {
    while (items[0] === BREAK) items.shift();
    while (items.at(-1) === BREAK) items.pop();
    const nodes = items.flatMap((i) => (i === BREAK ? [] : [...i.nodes, ...i.extra]));
    if (!nodes.some((n) => worth(n.nodeValue))) return;
    const unit = { block, items, nodes: new Map(), state: 'waiting' };
    for (const n of nodes) {
      if (unitOf.has(n)) drop(unitOf.get(n));
      unit.nodes.set(n, { src: n.nodeValue, out: n.nodeValue, shown: n.nodeValue });
      unitOf.set(n, unit);
    }
    units.add(unit);
  }

  function put(node, rec, value) {
    if (node.nodeValue === rec.shown && value !== rec.shown) node.nodeValue = value; // never over a change of the site's own
    rec.shown = value;
  }

  /** Forgets a unit and gives the page its own text back. */
  function drop(unit) {
    units.delete(unit);
    unit.state = 'dropped';
    for (const [node, rec] of unit.nodes) {
      put(node, rec, rec.src);
      unitOf.delete(node);
    }
  }

  // ---------- translating one unit ----------
  const textOf = (seg, unit) => clean(seg.nodes.map((n) => unit.nodes.get(n).src).join(''));

  /** Each piece on its own: labels side by side, or a sentence whose links got lost in translation. */
  async function translateEach(segs, texts) {
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      const t = worth(texts[i]) ? await translate(texts[i].trim()) : '';
      if (!t) { out.push(texts[i]); continue; }
      const lead = /^\s/.test(texts[i]) || (addSpaces && /[\p{L}\p{N}.,:;!?)”"]$/u.test(out.at(-1) ?? '') && /^[\p{L}\p{N}(“"]/u.test(t)) ? ' ' : '';
      out.push(lead + t + (/\s$/.test(texts[i]) ? ' ' : ''));
    }
    return out;
  }

  /** The translation of a run of items: one text per segment. */
  async function translateItems(items, unit) {
    const segs = items.filter((i) => i !== BREAK);
    const texts = segs.map((s) => textOf(s, unit));
    const breaks = items.length - segs.length;
    const byLine = async () => {
      const lines = [[]];
      for (const i of items) if (i === BREAK) lines.push([]); else lines.at(-1).push(i);
      const out = [];
      for (const line of lines) if (line.length) out.push(...await translateItems(line, unit));
      return out;
    };
    if (segs.length === 1) return translateEach(segs, texts);
    if (breaks && texts.join('').length > MAX_CHARS) return byLine();

    // Links and other marked-up words travel inside the sentence as <a1>…</a1>: the model keeps
    // the marks, so each part of the translation finds its way back to the right element.
    const mixed = new Set(segs.map((s) => s.top)).size > 1;
    const tagged = segs.filter((s) => mixed && s.top);
    const labels = tagged.length && !segs.some((s, i) => !s.top && worth(texts[i]));
    if (labels || tagged.length > MAX_TAGS) return breaks ? byLine() : translateEach(segs, texts);
    const slots = []; // what each stretch between two marks belongs to
    const marks = [];
    let text = '';
    for (const item of items) {
      if (item === BREAK) { text += '\n'; marks.push('\n'); continue; }
      const k = tagged.indexOf(item) + 1;
      const t = texts[segs.indexOf(item)];
      if (k) { marks.push(`<a${k}>`, `</a${k}>`); slots[marks.length - 1] = item; text += `<a${k}>${t}</a${k}>`; }
      else { slots[marks.length] = item; text += t; }
    }
    const answer = await translate(text.trim());
    if (!answer) return texts;
    const parts = answer.split(MARKS);
    if (parts.filter((_, i) => i % 2).join() !== marks.join()) return breaks ? byLine() : translateEach(segs, texts);
    const out = new Map(segs.map((s) => [s, '']));
    let last = null;
    let carry = '';
    parts.forEach((part, i) => {
      if (i % 2) { if (part === '\n') last = null; return; }
      const seg = slots[i / 2];
      if (seg) { out.set(seg, carry + clean(part)); carry = ''; last = seg; }
      else if (last) out.set(last, out.get(last) + clean(part)); // words where the page had none: they join the link before…
      else carry += clean(part); // …or after them
    });
    const result = segs.map((s) => out.get(s));
    if (/^\s/.test(texts[0])) result[0] = ` ${result[0].trimStart()}`;
    if (/\s$/.test(texts.at(-1))) result.push(`${result.pop().trimEnd()} `);
    return result;
  }

  function show(unit, texts) {
    const segs = unit.items.filter((i) => i !== BREAK);
    segs.forEach((seg, i) => {
      const main = seg.nodes.reduce((a, b) => (b.nodeValue.trim().length > a.nodeValue.trim().length ? b : a));
      for (const n of [...seg.nodes, ...seg.extra]) unit.nodes.get(n).out = n === main ? texts[i] : '';
    });
    if (!spaceless(tgt)) unit.block.dataset.lensText = ''; // overlay.css: break lines between words
    if (!original) for (const [node, rec] of unit.nodes) put(node, rec, rec.out);
  }

  // ---------- what is on screen comes first ----------
  const NEAR = 1.5; // screens of look-ahead
  /** How far a block is from the screen (px), or Infinity when it is hidden or too far to bother. */
  function distance(block) {
    const vh = block.ownerDocument.defaultView?.innerHeight ?? 0;
    const r = block.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < -vh * 0.5 || r.top > vh * NEAR) return Infinity;
    return r.top > vh ? r.top : r.bottom < 0 ? vh - r.bottom : Math.max(0, r.top) / vh;
  }

  async function pump() {
    if (running) return;
    running = true;
    while (!stopped) {
      let best = null;
      let bestD = Infinity;
      for (const u of units) {
        if (u.state !== 'waiting') continue;
        const d = distance(u.block);
        if (d === Infinity) drop(u); // scrolled past: found again when it comes back
        else if (d < bestD) { bestD = d; best = u; }
      }
      if (!best) break;
      best.state = 'busy';
      let texts = null;
      try { texts = await translateItems(best.items, best); } catch (e) { console.warn('Translation failed for block:', best.block, e); }
      if (best.state !== 'busy') continue; // the page changed it meanwhile
      best.state = 'done';
      if (texts) show(best, texts);
      onChange();
    }
    running = false;
  }

  return {
    /** Looks for text that is new, changed or has come near the screen. */
    scan(doc) {
      if (stopped || !doc.body) return;
      for (const u of [...units]) if ([...u.nodes.keys()].some((n) => !n.isConnected)) drop(u);
      const blocks = new Map(); // block -> near enough to translate now
      const walker = doc.createTreeWalker(doc.body, 4 /* text */);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const unit = unitOf.get(n);
        if (unit) {
          if (n.nodeValue === unit.nodes.get(n).shown) continue;
          drop(unit);
        }
        if (checked.get(n) === n.nodeValue) continue;
        if (!worth(n.nodeValue) || n.parentElement.closest(SKIP)) { checked.set(n, n.nodeValue); continue; }
        const block = blockOf(n);
        if (!blocks.has(block)) blocks.set(block, distance(block) < Infinity);
      }
      for (const [block, near] of blocks) if (near) for (const items of collect(block)) add(block, items);
      pump();
    },
    showOriginal(on) {
      original = on;
      for (const u of units) for (const [node, rec] of u.nodes) put(node, rec, on ? rec.src : rec.out);
    },
    stop() {
      stopped = true;
      for (const u of [...units]) drop(u);
    },
    get counts() {
      let done = 0;
      for (const u of units) if (u.state === 'done') done++;
      return { done, total: units.size };
    },
  };
}
