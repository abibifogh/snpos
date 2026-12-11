import type { Plugin } from 'vite';

/** The database's address as the two origins the app talks to, or null when it is not an address. */
export function originsOf(endpoint: unknown): [string, string] | null;
/** The policy, for a database at `endpoint`. */
export function policyFor(endpoint: unknown): string;
/** The Vite plugin: the tags, first in <head>, in built pages. */
export function securityMeta(): Plugin;
