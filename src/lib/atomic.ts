/**
 * Atomic file writer — temp + rename to avoid partial writes.
 * Replaces appendFileSync for all structured data.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

/** Write atomically: write temp → rename (same fs = atomic on all major OS) */
export function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  // Date.now() alone collides when independent runtime operations write the
  // same index during the same millisecond (for example parallel workers).
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (e: any) {
    if (e.code === 'EPERM' || e.code === 'EBUSY') {
      try { fs.unlinkSync(filePath); } catch {}
      fs.renameSync(tmp, filePath);
    } else {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
  }
}

/** Write a single chat message as its own file — no append, no concurrency issues.
 *  File: Groups/<name>/chat/<ts>_<from>.md
 */
export function writeChatMessage(groupDir: string, from: string, message: string): string {
  const chatDir = path.join(groupDir, 'chat');
  if (!fs.existsSync(chatDir)) fs.mkdirSync(chatDir, { recursive: true });
  const ts = Date.now();
  const filename = `${ts}_${sanitize(from)}.md`;
  const filePath = path.join(chatDir, filename);
  const content = `---\nfrom: ${from}\ndate: ${new Date().toISOString()}\n---\n\n${message}\n`;
  atomicWrite(filePath, content);
  return filename;
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
}
