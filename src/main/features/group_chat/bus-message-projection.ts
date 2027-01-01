import * as fs from "node:fs";
import * as path from "node:path";
import type { GroupMessage } from './visibility';
import { selectVisibleProducedFiles } from '../produced_files';

export function messageForVisibility(msg:GroupMessage):GroupMessage {
  if(!msg.process)return msg;const {process:_drop,...rest}=msg;return rest;
}

const PROJECTED_FILE_ARGS: Record<string, readonly string[]> = {
  write_file: ['path'],
  edit_file: ['path'],
  office_create: ['path'],
  office_edit: ['path'],
  transcript_glossary_scan: ['rawOutputPath'],
  transcript_glossary_apply: ['outputPath'],
};

/** Files a Backend (Runtime) turn wrote, read from its tool-call trail. The
 * executor path tracks these as it runs; the projected path only has the
 * trail, and without this the reply names files the user cannot open. */
export function projectedProducedFiles(process: GroupMessage['process'] | undefined): string[] {
  const paths: string[] = [];
  // An explicit `publish_outputs` declaration is the complete deliverable set:
  // the native Runtime host has already verified each path against this
  // session's write records, so prefer it over inferring files from write args
  // (which would also surface intermediate working files).
  let published: string[] = [];
  let hasPublishDeclaration = false;
  for (const item of process || []) {
    const event = (item as { type?: string; event?: { stream?: string; data?: any } }).event;
    if ((item as { type?: string }).type !== 'event' || event?.stream !== 'tool' || event.data?.phase !== 'start') continue;
    const args = event.data.arguments;
    if (event.data?.name === 'publish_outputs' && args && Array.isArray(args.paths)) {
      // A later declaration REPLACES the earlier one (core-agent semantics);
      // an explicit empty array means "no file deliverable", not "fall back".
      hasPublishDeclaration = true;
      const next: string[] = [];
      for (const value of args.paths) {
        if (typeof value !== 'string' || !path.isAbsolute(value)) continue;
        try { if (fs.statSync(value).isFile()) next.push(path.normalize(value)); } catch { /* rejected by the host */ }
      }
      published = next;
      continue;
    }
    const keys = PROJECTED_FILE_ARGS[String(event.data.name || '')];
    if (!keys || !args || typeof args !== 'object') continue;
    for (const key of keys) {
      const value = args[key];
      if (typeof value !== 'string' || !path.isAbsolute(value)) continue;
      try { if (fs.statSync(value).isFile()) paths.push(path.normalize(value)); } catch { /* not written */ }
    }
  }
  if (hasPublishDeclaration) return selectVisibleProducedFiles(published, published);
  return selectVisibleProducedFiles(paths);
}
