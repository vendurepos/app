import { createHash } from 'node:crypto';

/** #974: the rate limits only compare identifiers, so attempt rows keep a SHA-256 of the normalised name, never the name typed. */
export const attemptIdentifier = (username: string) => createHash('sha256').update(username.trim().toLowerCase(), 'utf8').digest('hex');
