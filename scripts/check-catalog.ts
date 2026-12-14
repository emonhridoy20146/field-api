/**
 * `pnpm check:catalog` (1.61.0, FR-SET-004, FR-AUD-005): admins never read a raw setting key or audit code.
 *  - every setting has label, help (bn + en) and a known group; every enum value has an option label; unit and bounds
 *    make sense;
 *  - every declared audit action has a bn + en label and a known group, and is declared once;
 *  - every audit action code written in a module's source (`audit.record({ action: '…' })`, either branch of a
 *    `cond ? '…' : '…'`, and the fixed part of a template like `task.${x}`) is declared in the catalog.
 *  - (1.62.0, FR-INB-004) every inbox type has a bn + en label;
 * Microfinance (Ashar Alo, ADR-MF-015) is skipped: it keeps its own settings, flags and audit catalog (mf_* collections), checked by its own tests.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { manifests } from '../src/app/register-modules.js';
import { AUDIT_GROUPS, SETTING_GROUPS } from '../src/core/module/catalog.js';
import type { I18n } from '../src/core/module/types.js';

const RESERVED = new Set(['microfinance']);
const UNITS = new Set(['min', 'h', 'd', 's', 'm', 'km', 'km/h', 'poisha', 'count', 'fraction']);
const settingGroups = new Set(SETTING_GROUPS.map((g) => g.key));
const auditGroups = new Set(AUDIT_GROUPS.map((g) => g.key));
const errors: string[] = [];
const notes: string[] = [];

const full = (t: I18n | undefined) => !!t && !!t.en?.trim() && !!t.bn?.trim();

let settings = 0;
for (const m of manifests) {
  if (RESERVED.has(m.name)) continue;
  for (const d of m.settings ?? []) {
    settings++;
    const at = `setting ${d.key} (${m.name})`;
    if (!full(d.label)) errors.push(`${at}: label needs bn and en`);
    if (!full(d.help)) errors.push(`${at}: help needs bn and en`);
    if (!d.group || !settingGroups.has(d.group))
      errors.push(`${at}: group ${d.group ?? '(none)'} is not in SETTING_GROUPS`);
    if (d.unit && !UNITS.has(d.unit)) errors.push(`${at}: unknown unit ${d.unit}`);
    if (d.min !== undefined && d.max !== undefined && d.min > d.max) errors.push(`${at}: min > max`);
    if (d.type === 'enum')
      for (const v of d.enum ?? [])
        if (!full(d.optionLabels?.[v])) errors.push(`${at}: option ${v} needs a bn and en label`);
  }
}

const declared = new Map<string, string>();
for (const m of manifests) {
  for (const a of m.auditActions ?? []) {
    const at = `audit action ${a.action} (${m.name})`;
    if (declared.has(a.action)) errors.push(`${at}: also declared by ${declared.get(a.action)}`);
    declared.set(a.action, m.name);
    if (!full(a.label)) errors.push(`${at}: label needs bn and en`);
    if (!auditGroups.has(a.group)) errors.push(`${at}: group ${a.group} is not in AUDIT_GROUPS`);
    if (!a.entity) errors.push(`${at}: entity is required`);
  }
}

let inboxTypes = 0;
for (const m of manifests) {
  if (RESERVED.has(m.name)) continue;
  for (const t of m.inboxTypes ?? []) {
    inboxTypes++;
    if (!full(t.label)) errors.push(`inbox type ${t.type} (${m.name}): label needs bn and en`);
  }
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === '__tests__' ? [] : files(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

const root = new URL('../src/modules/', import.meta.url).pathname;
let written = 0;
for (const m of manifests) {
  if (RESERVED.has(m.name)) continue;
  for (const file of files(join(root, m.name))) {
    const src = readFileSync(file, 'utf8');
    for (const call of src.matchAll(/audit\.record\(\s*\{/g)) {
      const body = src.slice(call.index!, call.index! + 700);
      const line = src.slice(0, call.index!).split('\n').length;
      const where = `${file.slice(root.length)}:${line}`;
      const action = /\baction(\s*:\s*([^,\n]+))?\s*,/.exec(body);
      if (!action) continue;
      const expr = (action[2] ?? '').trim();
      const template = /^`([a-z_.]+)\$\{/.exec(expr);
      // `cond ? 'a.b' : 'a.c'`: the codes are the dotted literals (the condition's literals are not codes).
      const literals = template ? [] : [...expr.matchAll(/'([a-z_]+\.[a-z_.]+)'/g)].map((x) => x[1]!);
      // `tag.review.${cond ? 'approved' : 'rejected'}`: prefix + each branch.
      const inner = template
        ? [...expr.slice(template[0].length).matchAll(/\?\s*'([a-z_]+)'\s*:\s*'([a-z_]+)'/g)].flatMap((x) => [
            x[1]!,
            x[2]!,
          ])
        : [];
      if (inner.length) literals.push(...inner.map((x) => template![1]! + x));
      if (literals.length) {
        for (const code of literals) {
          written++;
          if (!declared.has(code)) errors.push(`${where}: audit action ${code} is not in any manifest's auditActions`);
        }
      } else if (template) {
        written++;
        if (![...declared.keys()].some((k) => k.startsWith(template[1]!)))
          errors.push(`${where}: no declared audit action starts with ${template[1]}`);
      } else
        notes.push(`${where}: action comes from a variable (${expr || 'action'}); keep its values in auditActions`);
    }
  }
}

console.log(
  `settings: ${settings} · inbox types: ${inboxTypes} · audit actions declared: ${declared.size} · audit calls checked: ${written}`,
);
if (notes.length) console.log(`dynamic actions:\n - ${notes.join('\n - ')}`);
if (errors.length) {
  console.error(`\n${errors.length} problem(s):\n - ${errors.join('\n - ')}`);
  process.exit(1);
}
console.log('catalog OK');
