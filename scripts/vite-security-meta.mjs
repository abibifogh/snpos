/**
 * The rules a browser is told when it opens one of the apps.
 *
 * These apps are published on GitHub Pages, which sends the headers it likes
 * and no others: there is nowhere to say "scripts come from this site only".
 * So it is said in the page itself, in a <meta> tag written at build time.
 *
 * What it says:
 *
 * - Scripts come from this site's own built files and nowhere else, so text
 *   that somebody managed to get onto a screen cannot run as a program.
 * - Data goes to this site and to the database the app was built for (its
 *   address, and the same address for live updates), and nowhere else.
 * - Styles written on elements stay allowed, because the screens and the
 *   printed receipt are drawn that way. Pictures may come from anywhere over
 *   https.
 * - Other sites are told only the site somebody came from, never the page.
 *
 * What a <meta> tag cannot say, and so is not said here: "no other site may
 * frame this page" and "https only". GitHub Pages keeps to https itself when
 * Enforce HTTPS is ticked in the repository's Pages settings.
 *
 * Built pages only. In development Vite writes scripts into the page for its
 * own live reloading, which these rules would refuse.
 *
 * A new outside script, stylesheet or service has to be added here on
 * purpose, or the browser will refuse it. scripts/check-security-meta.mjs
 * checks every built page carries the tag and keeps to it.
 */
import { loadEnv } from 'vite';

/** The database's address as the two origins the app talks to: https for requests, wss for live updates. */
export function originsOf(endpoint) {
  try {
    const url = new URL(String(endpoint || ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return [url.origin, `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`];
  } catch {
    return null;
  }
}

/** The policy, for a database at `endpoint`. With no address known, any https one is allowed rather than none. */
export function policyFor(endpoint) {
  const db = originsOf(endpoint) || ['https:', 'wss:'];
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${db.join(' ')}`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/**
 * The Vite plugin: the tags, first in <head>, in built pages.
 * @returns {import('vite').Plugin}
 */
export function securityMeta() {
  let endpoint = '';
  return {
    name: 'snpos-security-meta',
    apply: 'build',
    config(config, { mode }) {
      const dir = config.envDir || process.cwd();
      endpoint = process.env.VITE_APPWRITE_ENDPOINT || loadEnv(mode, dir, 'VITE_').VITE_APPWRITE_ENDPOINT || '';
    },
    transformIndexHtml() {
      return [
        { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policyFor(endpoint) }, injectTo: 'head-prepend' },
        { tag: 'meta', attrs: { name: 'referrer', content: 'strict-origin-when-cross-origin' }, injectTo: 'head-prepend' },
      ];
    },
  };
}
