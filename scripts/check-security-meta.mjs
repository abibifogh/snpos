#!/usr/bin/env node
/**
 * Does every built app carry the rules, and keep to them?
 *
 * The rules are a <meta> tag written into each page at build time
 * (scripts/vite-security-meta.mjs). They fail quietly: leave the tag out and
 * nothing complains; add a script from a CDN and nothing complains here, the
 * page just stops doing that one thing once it is published. So after a
 * build, this reads each app's built page and insists on both.
 *
 *   npm run build && node scripts/check-security-meta.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { originsOf, policyFor } from './vite-security-meta.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const ok = (name, pass, detail = '') => { console.log(`${pass ? '  ok  ' : '  FAIL'} ${name}${pass || !detail ? '' : `  ${detail}`}`); if (!pass) failed += 1; };

// The policy itself.
const policy = policyFor('https://db.example.test/v1');
const part = (text, name) => (new RegExp(`(?:^|; )${name} ([^;]+)`).exec(text) || [, ''])[1];
ok('scripts come from this site only', part(policy, 'script-src') === "'self'", part(policy, 'script-src'));
ok('nothing may be run from text', !/unsafe-eval/.test(policy));
ok('data goes to this site and the database it was built for, by https and by live connection',
  part(policy, 'connect-src') === "'self' https://db.example.test wss://db.example.test", part(policy, 'connect-src'));
ok('the database address is read as an origin, whatever its path', String(originsOf('https://fra.cloud.appwrite.io/v1')) === 'https://fra.cloud.appwrite.io,wss://fra.cloud.appwrite.io');
ok('with no address known, any https database is allowed rather than none', part(policyFor(''), 'connect-src') === "'self' https: wss:");
ok('plugins are off and the page address cannot be moved', part(policy, 'object-src') === "'none'" && part(policy, 'base-uri') === "'self'");

// Each built page.
for (const app of ['admin', 'kitchen', 'menu', 'pos']) {
  const file = join(root, 'apps', app, 'dist', 'index.html');
  if (!existsSync(file)) { ok(`${app}: built (run npm run build first)`, false); continue; }
  const html = readFileSync(file, 'utf8');
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  ok(`${app}: the built page carries the rules`, Boolean(meta));
  ok(`${app}: they come before anything is loaded`, Boolean(meta) && html.indexOf(meta[0]) < html.search(/<(script|link)\b/));
  ok(`${app}: other sites are told only the site somebody came from`, /<meta name="referrer" content="strict-origin-when-cross-origin">/.test(html));
  if (meta) {
    const scripts = part(meta[1].replace(/&#39;|&apos;/g, "'"), 'script-src');
    ok(`${app}: scripts from this site only`, scripts === "'self'", scripts);
  }
  // The page has to keep to them: a script written into it, or fetched from another site, would not run.
  ok(`${app}: no script is written into the page`, !/<script(?![^>]*\bsrc=)[^>]*>/i.test(html));
  ok(`${app}: no handler is written on a tag`, !/\son(click|load|error)\s*=/i.test(html));
  const outside = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(https?:\/\/[^"]+)"/gi)].map((m) => m[1]);
  ok(`${app}: no script or stylesheet from another site`, outside.length === 0, outside.join(', '));
}

console.log(failed ? `\n${failed} FAILED` : '\nEvery built app carries the rules and keeps to them.');
process.exit(failed ? 1 : 0);
