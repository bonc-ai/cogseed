/** Operation-local optimistic read set. Owning readers register their inputs
 * before reading and still perform their normal semantic/schema checks. This
 * proves only input stability; it never grants permission, persists state,
 * acquires a lock, or clears a cache. */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';

export interface ReadInputProof {
  file(path: string): void;
  directory(path: string): void;
  assertCurrent(): void;
}

export class ReadInputChangedError extends Error {
  constructor() {
    super('read proof input changed');
  }
}

export function createReadInputProof(): ReadInputProof {
  const inputs = new Map<string, { read: () => string; value: string }>();
  const observe = (key: string, read: () => string) => {
    const value = read(), prior = inputs.get(key);
    if (prior && prior.value !== value) throw new ReadInputChangedError();
    if (!prior) inputs.set(key, { read, value });
  };
  const absent = (error: unknown): string => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  };
  return {
    file(file) {
      observe(`file:${file}`, () => {
        try { return `${fs.realpathSync(file)}:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`; }
        catch (error) { return absent(error); }
      });
    },
    directory(dir) {
      observe(`dir:${dir}`, () => {
        try { return JSON.stringify(fs.readdirSync(dir,{withFileTypes:true}).map(e=>[e.name,e.isDirectory(),e.isSymbolicLink()]).sort()); }
        catch (error) { return absent(error); }
      });
    },
    assertCurrent() {
      for (const {read,value} of inputs.values()) if (read() !== value) throw new ReadInputChangedError();
    },
  };
}
