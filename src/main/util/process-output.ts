/** Bounded process-stream capture. No spawn, logging or feature dependencies.
 * Synchronous bounded writes avoid an unbounded async queue/backpressure on the
 * child; a failed store is disabled while incoming bytes continue to drain.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isPathAllowed } from './path-sandbox';
import { buildPersistedOutputMarkerFromPreview, esticogseedToolResultTokens } from './tool-result-cap';

export const PROCESS_PREVIEW_BYTES = 1024 * 1024;
export const PROCESS_FILE_BYTES = 64 * 1024 * 1024;
export interface CapturedProcessOutput {
  preview: string;
  previewTruncated: boolean;
  fileTruncated: boolean;
  receivedBytes: number;
  savedBytes: number;
  path?: string;
  ref?: string;
  /** Sanitized code only. No OS error message may reach worker stdout. */
  saveError?: string;
}
export interface ProcessOutputCaptureOptions {
  directory: string;
  /** Trusted local Result Store root, supplied by the owner of user paths. */
  allowedRoot: string;
  toolName: string;
  stream: 'stdout' | 'stderr';
  maxPreviewBytes?: number;
  maxFileBytes?: number;
}
export function createProcessOutputCapture(options: ProcessOutputCaptureOptions) {
  const previewLimit = Math.min(PROCESS_PREVIEW_BYTES, Math.max(0, options.maxPreviewBytes ?? PROCESS_PREVIEW_BYTES));
  const fileLimit = Math.min(PROCESS_FILE_BYTES, Math.max(0, options.maxFileBytes ?? PROCESS_FILE_BYTES));
  const name = `${options.toolName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}_${options.stream}`;
  const hash = createHash('sha256').update(name).update('\0');
  let preview: Buffer | undefined;
  let previewBytes = 0;
  let receivedBytes = 0;
  let savedBytes = 0;
  let fd: number | undefined;
  let temp: string | undefined;
  let directory: string | undefined;
  let saveError: string | undefined;
  let result: CapturedProcessOutput | undefined;
  const fail = (error: unknown) => {
    savedBytes = 0;
    saveError = (error as NodeJS.ErrnoException)?.code || 'E_PROCESS_OUTPUT_SAVE_FAILED';
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* original error retained */ } fd = undefined; }
    if (temp) { try { fs.unlinkSync(temp); } catch { /* failed partial output is not advertised */ } }
  };
  return {
    write(chunk: Buffer): void {
      if (result) return;
      receivedBytes = Math.min(Number.MAX_SAFE_INTEGER, receivedBytes + chunk.length);
      const keep = Math.min(chunk.length, previewLimit - previewBytes);
      if (keep > 0) {
        // One allocation bounds actual retained memory even for one-byte chunks.
        preview ??= Buffer.allocUnsafe(previewLimit);
        chunk.copy(preview, previewBytes, 0, keep);
        previewBytes += keep;
      }
      const store = Math.min(chunk.length, fileLimit - savedBytes);
      if (saveError || store <= 0) return;
      try {
        if (fd === undefined) {
          if (!isPathAllowed(options.directory, [options.allowedRoot])) {
            throw Object.assign(new Error('output store denied'), { code: 'E_PROCESS_OUTPUT_PATH_DENIED' });
          }
          fs.mkdirSync(options.directory, { recursive: true });
          if (!isPathAllowed(options.directory, [options.allowedRoot])) {
            throw Object.assign(new Error('output store denied'), { code: 'E_PROCESS_OUTPUT_PATH_DENIED' });
          }
          directory = fs.realpathSync(options.directory);
          temp = path.join(directory, `.process-${randomUUID()}.tmp`);
          fd = fs.openSync(temp, 'wx', 0o600);
        }
        let offset = 0;
        while (offset < store) {
          const written = fs.writeSync(fd, chunk, offset, store - offset);
          if (written <= 0) throw Object.assign(new Error('short write'), { code: 'E_PROCESS_OUTPUT_SHORT_WRITE' });
          hash.update(chunk.subarray(offset, offset + written));
          offset += written;
          savedBytes += written;
        }
      } catch (error) { fail(error); }
    },
    finish(complete = true): CapturedProcessOutput {
      if (result) return result;
      let target: string | undefined;
      let ref: string | undefined;
      if (fd !== undefined) {
        try {
          fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
          ref = `${name}.${hash.digest('hex')}`;
          target = path.join(directory!, `${ref}.txt`);
          fs.renameSync(temp!, target);
        } catch (error) { target = undefined; ref = undefined; fail(error); }
      }
      result = { preview: preview?.subarray(0, previewBytes).toString('utf8') ?? '',
        previewTruncated: receivedBytes > previewBytes, fileTruncated: receivedBytes > savedBytes || !complete,
        receivedBytes, savedBytes, ...(target ? { path: target, ref } : {}), ...(saveError ? { saveError } : {}) };
      preview = undefined;
      return result;
    },
  };
}

/** Output notices are part of the business result, never console/protocol writes. */
export function processOutputNotice(output: CapturedProcessOutput, stream: 'stdout' | 'stderr'): string {
  const notices: string[] = [];
  if (output.previewTruncated) notices.push(`[${stream} preview truncated; received ${output.receivedBytes} bytes]`);
  if (output.saveError) notices.push(`[${stream} output save failed: ${output.saveError}; full output was not preserved]`);
  if (output.fileTruncated && !output.saveError) notices.push(`[${stream} saved output is an incomplete prefix (${output.savedBytes} bytes); remaining output was drained]`);
  return notices.join('\n');
}

/** Render bounded previews and retrievable per-stream refs without losing warnings. */
export function formatProcessOutput(stdout: CapturedProcessOutput, stderr: CapturedProcessOutput, toolName: string, isError: boolean): string {
  return ([['stdout', stdout], ['stderr', stderr]] as const).flatMap(([stream, output]) => {
    if (!output.receivedBytes && !output.saveError) return [];
    const large = output.previewTruncated || esticogseedToolResultTokens(output.preview) > 600;
    const body = large && output.path
      ? buildPersistedOutputMarkerFromPreview(output.path, `${toolName}_${stream}`, output.preview, {
        sizeChars: output.savedBytes, estimatedTokens: Math.ceil(output.savedBytes / 4),
        isError, sourceTruncated: output.fileTruncated,
      })
      : (large ? `${output.preview.slice(0, 2000)}\n[additional preview omitted]` : output.preview);
    return [body, processOutputNotice(output, stream)].filter(Boolean);
  }).join('\n');
}
