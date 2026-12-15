/** Append-only, hash-chained audit log stored outside the agent workspace. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson } from './sign.js';

const GENESIS = '0'.repeat(64);
// Per-file promise chains serialize read-modify-append inside one process.
// Run a single writer process per audit file; concurrent processes need an
// external lock (e.g. flock) because Node has no cross-process mutex here.
const chains = new Map();

function entryHash(entry) {
  return createHash('sha256')
    .update(canonicalJson({ seq: entry.seq, time: entry.time, prevHash: entry.prevHash, record: entry.record }))
    .digest('hex');
}

async function appendUnlocked(file, record) {
  if (typeof file !== 'string' || file === '') throw new Error('audit file is required');
  await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  let existing = '';
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let prevHash = GENESIS;
  let seq = 1;
  const lines = existing.split('\n').filter((line) => line.trim() !== '');
  if (lines.length > 0) {
    const last = JSON.parse(lines[lines.length - 1]);
    prevHash = last.hash;
    seq = lines.length + 1;
  }
  const entry = { seq, time: new Date().toISOString(), prevHash, record };
  entry.hash = entryHash(entry);
  await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export function appendAuditRecord(file, record) {
  if (typeof file !== 'string' || file === '') return Promise.reject(new Error('audit file is required'));
  const key = path.resolve(file);
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(() => appendUnlocked(key, record), () => appendUnlocked(key, record));
  chains.set(key, run.catch(() => undefined));
  return run;
}

export async function verifyAuditChain(file) {
  const errors = [];
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    return { ok: false, entries: 0, errors: [`cannot read audit file: ${error?.message ?? error}`] };
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  let prevHash = GENESIS;
  for (const [index, line] of lines.entries()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      errors.push(`line ${index + 1}: invalid JSON`);
      prevHash = '';
      continue;
    }
    if (entry.seq !== index + 1) errors.push(`line ${index + 1}: expected seq ${index + 1}, got ${entry.seq}`);
    if (entry.prevHash !== prevHash) errors.push(`line ${index + 1}: prevHash mismatch`);
    if (entry.hash !== entryHash(entry)) errors.push(`line ${index + 1}: hash mismatch`);
    prevHash = entry.hash;
  }
  return { ok: errors.length === 0, entries: lines.length, lastHash: prevHash, errors };
}
