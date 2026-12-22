import {
  appendFileSync, closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync, readFileSync, existsSync, statSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** A batch is one complete JSON record: a torn write exposes none of its events. */
export function journalEvents(record: unknown): readonly unknown[] {
  if (!record || typeof record !== 'object' || !('penroJournalBatch' in record)) return [record];
  if (record.penroJournalBatch !== 1 || !('events' in record) || !Array.isArray(record.events) || !record.events.length)
    throw Error('Invalid or unsupported journal batch.');
  return record.events;
}
/** Atomic publication on the same local volume; never expose a partial projection. */
export function atomicWritePrivate(path: string, contents: string): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* An interrupted rename may already have committed. */ }
    throw error;
  }
}

/**
 * The JSONL remains the sole source of truth. SQLite contributes only its OS-released,
 * cross-process LOCAL-file lock; no records are stored in the sidecar. No stale PID
 * guessing and no lock retry loop on the request path. Do not share this over NFS.
 */
export class JournalFile {
  private readonly file: string;
  private readonly guard: string;
  private position = -1;

  constructor(path: string) {
    this.file = path;
    this.guard = dirname(path) + '/.penro-writer.sqlite';
  }

  private withLock<T>(fn: () => T): T {
    closeSync(openSync(this.guard, 'a', 0o600));
    const db = new DatabaseSync(this.guard);
    try {
      try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
      catch (cause) { throw Error('Cannot acquire local journal writer lock; reopen and retry.', { cause }); }
      return fn();
    } finally { db.close(); } // implicit rollback releases the lock, even after process death
  }

  replay(accept: (event: unknown) => void): void {
    this.position = -1;
    this.withLock(() => {
      const fd = openSync(this.file, 'a+', 0o600);
      try {
        const size = fstatSync(fd).size;
        let offset = 0, through = 0, parts: Buffer[] = [], length = 0;
        const line = () => Buffer.concat(parts, length).toString('utf8');
        // Bound temporary buffers to one record plus one chunk, not the entire archive.
        while (offset < size) {
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
          const count = readSync(fd, chunk, 0, chunk.length, offset);
          if (!count) throw Error('Journal changed during replay.');
          let start = 0;
          while (start < count) {
            const pos = chunk.subarray(start, count).indexOf(10);
            const end = pos < 0 ? count : start + pos;
            if (end > start) { parts.push(chunk.subarray(start, end)); length += end - start; }
            if (pos < 0) break;
            if (length) {
              let value: unknown;
              try { value = JSON.parse(line()); }
              catch (cause) { throw Error('Invalid complete journal record at byte ' + through, { cause }); }
              for (const event of journalEvents(value)) accept(event);
            }
            through = offset + end + 1; length = 0; parts = []; start = end + 1;
          }
          offset += count;
        }
        if (!length) { this.position = size; return; }
        // Legacy complete final JSON without LF survives; a torn final record never commits.
        let value: unknown;
        try { value = JSON.parse(line()); }
        catch {
          ftruncateSync(fd, through); fsyncSync(fd); this.position = through; return;
        }
        for (const event of journalEvents(value)) accept(event);
        appendFileSync(fd, '\n');
        fsyncSync(fd); this.position = size + 1;
      } finally { closeSync(fd); }
    });
  }

  /** A stale writer must not rewind a derived manifest even when it has no new events. */
  publishDerived(path: string, text: string): void {
    this.withLock(() => {
      if (this.position < 0 || statSync(this.file).size !== this.position)
        throw Error('Journal changed by another writer; reopen and retry.');
      if (!existsSync(path) || readFileSync(path, 'utf8') !== text) atomicWritePrivate(path, text);
    });
  }

  appendMany(events: readonly unknown[]): void {
    if (events.length) this.append(events.length === 1 ? events[0] : { penroJournalBatch: 1, events });
  }

  append(event: unknown): void {
    if (this.position < 0) throw Error('Journal not ready; reopen and replay.');
    const encoded = JSON.stringify(event) + '\n';
    this.withLock(() => {
      const fd = openSync(this.file, 'r+');
      try {
        if (fstatSync(fd).size !== this.position) {
          this.position = -1; throw Error('Journal changed by another writer; reopen and retry.');
        }
        // O_APPEND is set by opening history separately; every cooperative writer holds the lock.
        try { appendFileSync(this.file, encoded, {flush: true}); }
        catch (cause) { this.position = -1; throw Error('Journal write outcome unknown; reopen and replay.', { cause }); }
        this.position += Buffer.byteLength(encoded);
      } finally { closeSync(fd); }
    });
  }
}
