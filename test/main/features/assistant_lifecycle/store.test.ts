import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-store-user';
let tmp: string;
let previous: string | undefined;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-lifecycle-store-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('assistant lifecycle gate store', () => {
  it('round-trips a pending gate and treats a missing file as no gate', async () => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    expect(await store.readAssistantLifecycleGate(USER, 'agent-a')).toBeNull();
    const written = await store.writeAssistantLifecycleGate(USER, {
      schemaVersion: 1, ownerId: USER, agentId: 'agent-a', state: 'deletion_pending',
      revision: 'a'.repeat(64), operationId: 'op-1', updatedAt: '2026-12-03T00:00:00.000Z',
    });
    expect(written).toMatchObject({ state: 'deletion_pending', operationId: 'op-1' });
    expect(await store.readAssistantLifecycleGate(USER, 'agent-a')).toEqual(written);
    await store.clearAssistantLifecycleGate(USER, 'agent-a');
    expect(await store.readAssistantLifecycleGate(USER, 'agent-a')).toBeNull();
  });

  it('rejects an invalid or corrupt gate instead of treating it as available', async () => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    await expect(store.writeAssistantLifecycleGate(USER, {
      schemaVersion: 1, ownerId: 'someone-else', agentId: 'agent-a', state: 'deletion_pending',
      revision: 'a'.repeat(64), operationId: 'op-1', updatedAt: '2026-12-03T00:00:00.000Z',
    })).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_CORRUPT' });
    const file = store.assistantLifecycleGateFile(USER, 'agent-a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken', 'utf8');
    await expect(store.readAssistantLifecycleGate(USER, 'agent-a')).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_CORRUPT' });
  });
});


describe('existing gate corruption remains blocking', () => {
  it.each(['null', '{}'])('never treats existing %s as missing', async content => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const {withAssistantLifecycleAdmission} = await import('../../../../src/main/features/assistant_lifecycle/admission');
    const file = store.assistantLifecycleGateFile(USER, 'agent-corrupt');
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, content);
    const execute = vi.fn(async () => 'must not execute');
    await expect(withAssistantLifecycleAdmission(USER, 'agent-corrupt', execute))
      .rejects.toMatchObject({code:'E_ASSISTANT_LIFECYCLE_CORRUPT'});
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses an unreadable path instead of trusting existsSync false', async () => {
    const store = await import('../../../../src/main/features/assistant_lifecycle/store');
    const file = store.assistantLifecycleGateFile(USER, 'agent-private');
    await store.writeAssistantLifecycleGate(USER,{schemaVersion:1,ownerId:USER,agentId:'agent-private',state:'deletion_pending',revision:'a'.repeat(64),operationId:'op-private',updatedAt:'2026-12-03T00:00:00Z'});
    const exists = fs.existsSync, stat = fs.promises.stat;let deniedReads=0;
    // existsSync masks EACCES as false. Model that filesystem boundary only.
    const existsFault=vi.spyOn(fs,'existsSync').mockImplementation(p => String(p)===file ? false : exists(p));
    const statFault=vi.spyOn(fs.promises,'stat').mockImplementation(((p:any,...args:any[])=> {
      if(String(p)===file){deniedReads++;return Promise.reject(Object.assign(new Error('denied'),{code:'EACCES'}));}
      return (stat as any)(p,...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      await expect(store.readAssistantLifecycleGate(USER,'agent-private'))
        .rejects.toMatchObject({code:'E_ASSISTANT_LIFECYCLE_CORRUPT'});
      expect(deniedReads).toBe(1);
    } finally {statFault.mockRestore();existsFault.mockRestore();syncBuiltinESMExports();}
  });

  it('refuses a gate that disappears after stat rather than reopening admission', async () => {
    const store=await import('../../../../src/main/features/assistant_lifecycle/store');
    const {withAssistantLifecycleAdmission}=await import('../../../../src/main/features/assistant_lifecycle/admission');
    const file=store.assistantLifecycleGateFile(USER,'agent-raced');
    await store.writeAssistantLifecycleGate(USER,{schemaVersion:1,ownerId:USER,agentId:'agent-raced',state:'deletion_pending',revision:'b'.repeat(64),operationId:'op-raced',updatedAt:'2026-12-03T00:00:00Z'});
    const stat=fs.promises.stat;let removed=0;
    const fault=vi.spyOn(fs.promises,'stat').mockImplementation((async (p:any,...args:any[])=>{
      const result=await (stat as any)(p,...args);
      if(String(p)===file){await fs.promises.unlink(file);removed++;}
      return result;
    }) as any);
    const execute=vi.fn(async()=> 'must not execute');
    try {
      await expect(withAssistantLifecycleAdmission(USER,'agent-raced',execute))
        .rejects.toMatchObject({code:'E_ASSISTANT_LIFECYCLE_CORRUPT'});
      expect(removed).toBe(1);expect(execute).not.toHaveBeenCalled();
    } finally {fault.mockRestore();}
  });

  it('keeps durable lifecycle state in the existing personal_bot user domain', async () => {
    const paths=await import('../../../../src/main/paths');
    const store=await import('../../../../src/main/features/assistant_lifecycle/store');
    expect(path.relative(paths.userPersonalBotCloudDir(USER),store.assistantLifecycleGateFile(USER,'agent-a')))
      .toBe(path.join('assistant_lifecycle','agent-a.json'));
    expect(store.assistantLifecycleGateFile(USER,'agent-a')).not.toBe(store.assistantLifecycleGateFile('other-user','agent-a'));
  });
});
