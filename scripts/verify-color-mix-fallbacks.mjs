#!/usr/bin/env node
// Verifies every color-mix() declaration in public/*.css has a fallback:
// either an earlier complete declaration of the SAME property on the same line,
// or on a preceding line within the same rule, or the custom-property is
// guarded by an @supports block. Reports violations.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(process.cwd(), 'public');
let bad = 0, total = 0;

for (const f of readdirSync(DIR).filter(f => f.endsWith('.css'))) {
  const lines = readFileSync(join(DIR, f), 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.includes('color-mix(')) continue;
    // custom-prop defs are handled via @supports (only journey-soft)
    if (/--[\w-]+\s*:\s*(?![^;]*color-mix)|--[\w-]+\s*:[^;]*color-mix/.test(raw)) {
      const ctx = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
      if (ctx.includes('@supports')) continue;
    }
    if (raw.includes('@supports')) continue; // guard lines themselves
    total++;
    // tokenize declarations on this line (top-level ';' split, ignore braces)
    const lineNoBrace = raw.replace(/[{}]/g, ';');
    const decls = lineNoBrace.split(';').map(s => s.trim()).filter(Boolean);
    const cmIdx = decls.findIndex(d => d.includes('color-mix('));
    let ok = false;
    if (cmIdx > 0) {
      // same property name earlier on this line
      const prop = decls[cmIdx].split(':')[0].trim().replace(/.*\s/, '');
      for (let k = 0; k < cmIdx; k++) {
        const p = decls[k].split(':')[0].trim().replace(/.*\s/, '');
        if (p === prop && !decls[k].includes('color-mix(')) { ok = true; break; }
      }
    }
    if (!ok) {
      // previous lines in the same rule (until '}' or selector line)
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
        const prev = lines[j].trim();
        if (prev === '' || prev.startsWith('/*')) continue;
        if (prev.endsWith('{') || prev === '}') break;
        if (prev.includes('color-mix(')) continue;
        const prop = decls[cmIdx]?.split(':')[0].trim().replace(/.*\s/, '');
        if (prop && new RegExp(`(^|[^\\w-])${prop}\\s*:`).test(prev)) { ok = true; break; }
      }
    }
    if (!ok) { bad++; console.log(`${f}:${i + 1} NO FALLBACK: ${raw.trim().slice(0, 110)}`); }
  }
}
console.log(`\n${total} color-mix declarations checked, ${bad} without fallback`);
process.exit(bad ? 1 : 0);
