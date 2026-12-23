import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Auxiliary state only. A cache failure must never undo a committed edit or hide its receipt.
export class SessionCache {
  private readonly file: string;
  private readonly session: string;
  constructor(directory: string, session: string, name: 'counters' | 'learning') {
    this.file = join(directory, 'penro-' + name + '.json');
    this.session = session;
  }
  read(): unknown {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (data?.version === 1 && data.session === this.session) return data.value;
    } catch { /* Missing or damaged cache: start cold. */ }
  }
  clear() {
    try { rmSync(this.file, { force: true }); } catch { /* Best effort. */ }
  }
  write(value: unknown) {
    const tmp = this.file + '.' + randomUUID();
    try {
      const data = JSON.stringify({ version: 1, session: this.session, value });
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.file);
      return true;
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* Best effort. */ }
      return false;
    }
  }
}
