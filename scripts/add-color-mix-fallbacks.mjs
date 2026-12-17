#!/usr/bin/env node
// Inserts a fallback declaration before every declaration that uses color-mix()
// in public/*.css. The fallback duplicates the declaration with each color-mix()
// substituted by an equivalent computed rgb()/rgba(). Safari 15–16.1 drops
// color-mix() declarations; with the fallback they render a near-identical
// result. Modern browsers are visually unchanged (the color-mix line still wins).
//
// Notes:
// - Custom-property definitions (--x: color-mix(...)) are skipped and reported.
// - Theme variables are resolved cross-file (first definition wins). Fallbacks
//   are therefore approximations under non-default themes — acceptable since
//   they only apply in browsers that lack color-mix().
// Usage: node scripts/add-color-mix-fallbacks.mjs [--check]
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const CSS_DIR = join(process.cwd(), 'public');
const checkOnly = process.argv.includes('--check');
const files = readdirSync(CSS_DIR).filter(f => f.endsWith('.css'));

// ---- color math ----
const clamp = x => Math.min(255, Math.max(0, x));
function parseHex(hex) {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (h.length === 8) { const a = parseInt(h.slice(6, 8), 16) / 255; h = h.slice(0, 6); return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a }; }
  if (h.length !== 6) return null;
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
}
function resolveValue(token, vars) {
  token = token.trim();
  if (token === 'transparent') return { kind: 'color', value: { r: 0, g: 0, b: 0, a: 0 } };
  if (/^#[0-9a-fA-F]{3,8}$/.test(token)) { const c = parseHex(token); return c ? { kind: 'color', value: c } : { kind: 'fail' }; }
  const varMatch = token.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*([\s\S]+?)\s*)?\)$/);
  if (varMatch) {
    const resolved = vars[varMatch[1]];
    if (resolved && resolved.kind === 'color') return resolved;
    if (varMatch[2]) return resolveValue(varMatch[2], vars);
    return { kind: 'fail' };
  }
  const rgbMatch = token.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (rgbMatch) return { kind: 'color', value: { r: +rgbMatch[1], g: +rgbMatch[2], b: +rgbMatch[3], a: rgbMatch[4] === undefined ? 1 : +rgbMatch[4] } };
  return { kind: 'fail' };
}
function mixColors(c1, p1, c2, p2) {
  const total = p1 + p2 || 1;
  return {
    r: (c1.r * p1 + c2.r * p2) / total,
    g: (c1.g * p1 + c2.g * p2) / total,
    b: (c1.b * p1 + c2.b * p2) / total,
    a: (c1.a * p1 + c2.a * p2) / total,
  };
}
function colorToCss(c) {
  const rgb = `${Math.round(clamp(c.r))}, ${Math.round(clamp(c.g))}, ${Math.round(clamp(c.b))}`;
  return c.a >= 0.999 ? `rgb(${rgb})` : `rgba(${rgb}, ${Math.round(c.a * 1000) / 1000})`;
}

// ---- collect resolvable custom properties (cross-file, first definition wins) ----
function collectVars(css, vars = {}) {
  const re = /(--[\w-]+)\s*:\s*([^;{}]+);/g;
  let m;
  while ((m = re.exec(css))) {
    const [, name, raw] = m;
    if (vars[name] === undefined) {
      const val = resolveValue(raw.trim(), vars);
      if (val.kind === 'color') vars[name] = val;
    }
  }
  return vars;
}
const globalVars = {};
for (const file of files) collectVars(readFileSync(join(CSS_DIR, file), 'utf8'), globalVars);

// ---- resolve the args of one color-mix(...) -> css color ----
function colorMixToRgba(inner, vars) {
  const m = inner.match(/^in\s+\w+(?:\s+\w+)?\s*,\s*([\s\S]+)$/);
  if (!m) return null;
  const body = m[1];
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  if (parts.length !== 2) return null;
  const stop = raw => {
    const s = raw.trim().match(/^([\s\S]+?)\s+(\d+(?:\.\d+)?)\s*%$/);
    if (s) return { token: s[1].trim(), pct: parseFloat(s[2]) / 100 };
    return { token: raw.trim(), pct: 1 };
  };
  const A = stop(parts[0]);
  const B = stop(parts[1]);
  const ca = resolveValue(A.token, vars);
  const cb = resolveValue(B.token, vars);
  if (ca.kind !== 'color' || cb.kind !== 'color') return null;
  return colorToCss(mixColors(ca.value, A.pct, cb.value, B.pct));
}

// ---- replace every color-mix() in a value text ----
function substituteColorMixes(value, vars) {
  let out = '', i = 0, replaced = 0;
  while (i < value.length) {
    const idx = value.indexOf('color-mix(', i);
    if (idx === -1) { out += value.slice(i); break; }
    let depth = 0, end = -1;
    for (let j = idx + 'color-mix('.length - 1; j < value.length; j++) {
      if (value[j] === '(') depth++;
      else if (value[j] === ')') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end === -1) { out += value.slice(i); break; }
    const inner = value.slice(idx + 'color-mix('.length, end);
    const rgba = colorMixToRgba(inner, vars);
    if (rgba) { out += value.slice(i, idx) + rgba; replaced++; }
    else out += value.slice(i, end + 1);
    i = end + 1;
  }
  return { out, replaced };
}

// ---- main pass: match declarations containing color-mix, insert inline fallback ----
const declRe = /(--[\w-]+|[a-zA-Z][a-zA-Z-]*)\s*:\s*([^;{}]*color-mix\([^;{}]*\)[^;{}]*)\s*(!important)?\s*;/g;

let total = 0;
for (const file of files) {
  const path = join(CSS_DIR, file);
  const original = readFileSync(path, 'utf8');
  const vars = { ...globalVars };
  collectVars(original, vars); // per-file overrides (first def in file wins? no: global first) — keep global, add file-local unknowns
  let inserted = 0, skippedCustom = 0, skipped = 0;
  const out = original.replace(declRe, (full, prop, value, important) => {
    if (prop.startsWith('--')) { skippedCustom++; return full; }
    const { out: transformed, replaced } = substituteColorMixes(value.trim(), vars);
    if (!replaced) { skipped++; return full; }
    const imp = important ? ' !important' : '';
    inserted++;
    // inline insertion preserves single-line rules and multi-line formatting
    return `${prop}: ${transformed}${imp}; ${full}`;
  });
  if (inserted > 0 && !checkOnly) writeFileSync(path, out);
  if (inserted > 0 || skippedCustom > 0 || skipped > 0) {
    console.log(`${file}: ${inserted} inserted${skippedCustom ? `, ${skippedCustom} custom-prop skipped` : ''}${skipped ? `, ${skipped} unresolvable skipped` : ''}`);
  }
  total += inserted;
}
console.log(checkOnly ? `CHECK MODE: would insert ${total} fallback declarations` : `Done: ${total} fallback declarations inserted`);
