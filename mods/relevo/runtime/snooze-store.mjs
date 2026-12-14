import path from 'node:path';
import { pruneSnoozed } from '../lib/snooze.js';
import { updateLockedAsync } from './store.mjs';

export const SNOOZE_FILE = '.local/state/relevo/snoozed.json';
export const MAX_SNOOZE_READ_BYTES = 131072;
export const MAX_SNOOZE_ENTRIES = 500;

function httpError(statusCode, message) {
  const err = Error(message);
  err.statusCode = statusCode;
  return err;
}

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
function validateId(id) {
  if (typeof id !== 'string' || !id || id.length > 512 || /[\r\n\0]/.test(id) || FORBIDDEN_IDS.has(id)) {
    throw httpError(400, 'Invalid snooze id');
  }
  return id;
}

function normalizeEntry(id, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Number.isFinite(entry.until)) {
    throw httpError(400, 'Invalid snooze entry');
  }
  return {
    until: Math.round(entry.until),
    kind: typeof entry.kind === 'string' && entry.kind ? entry.kind.slice(0, 64) : '30m',
    untilCi: Boolean(entry.untilCi),
    since: Number.isFinite(entry.since) ? entry.since : 0,
    label: typeof entry.label === 'string' && entry.label ? entry.label.slice(0, 200) : id,
  };
}

// Serializes snoozed.json updates across Reviews (runtime CLI) and Glance via a shared lock file.
export async function updateSnoozedFile(homeDir, delta = null, { nowSec = Date.now() / 1000, waitMs = 5000 } = {}) {
  if (typeof homeDir !== 'string' || !path.isAbsolute(homeDir) || path.resolve(homeDir) === path.parse(homeDir).root) {
    throw httpError(400, 'An explicit absolute home directory is required');
  }
  const baseHome = path.resolve(homeDir);
  const setOp = delta?.set ? { id: validateId(delta.set.id), entry: normalizeEntry(delta.set.id, delta.set.entry) } : null;
  const delId = delta?.del !== undefined && delta?.del !== null ? validateId(delta.del) : null;
  const snoozePath = path.join(baseHome, SNOOZE_FILE);

  try {
    return await updateLockedAsync(snoozePath, (current) => {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw httpError(500, 'Snooze store invalid');
      }
      const pruned = pruneSnoozed(current, nowSec);
      if (setOp) {
        if (!Object.hasOwn(pruned, setOp.id) && Object.keys(pruned).length >= MAX_SNOOZE_ENTRIES) {
          throw httpError(507, 'Too many active snoozes');
        }
        pruned[setOp.id] = setOp.entry;
      }
      if (delId) delete pruned[delId];
      return pruneSnoozed(pruned, nowSec);
    }, {
      boundary: path.dirname(snoozePath),
      maxBytes: MAX_SNOOZE_READ_BYTES,
      trailingNewline: true,
      waitMs,
    });
  } catch (err) {
    if (err?.statusCode) throw err;
    if (err?.code === 'TOO_LARGE') throw httpError(507, 'Snooze store full');
    if (err?.code === 'CORRUPT_JSON') throw httpError(500, 'Snooze store corrupt');
    if (err?.code === 'LOCK_BUSY') throw httpError(503, 'Snooze store busy');
    throw httpError(500, 'Snooze store unreadable');
  }
}
