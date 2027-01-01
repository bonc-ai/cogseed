import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../../logger";
import { conversationLayout } from "../../util/project-layout";
import { appendJsonlAtomic, appendJsonlByIdIdempotent } from "../../storage";
import { taskLearningMetadata } from "../cogseed_backend/types";
import { matchesStableMessage } from "./turn-replay";
import type { GroupMessage } from "./visibility";

const log = createLogger('group_chat.bus.message_store');

export async function appendMain(
  uid: string,
  cid: string,
  msg: GroupMessage,
  participantActivity: import("../chats").ConversationParticipantActivity,
  skipConversationActivityBump = false,
  stableId: boolean | 'projected-turn' = false,
  isCurrent?: () => boolean,
  authorize?: () => Promise<void | (()=>void)>,
): Promise<GroupMessage | null> {
  if (msg.run_id) {
    const run = await (await import('./run_store')).readRun(uid,cid,msg.run_id);
    const inherited=taskLearningMetadata(run?.input_snapshot);
    const own=taskLearningMetadata(msg);
    if(inherited.task_learning_deny_refs || inherited.task_learning_unresolved)Object.assign(msg,inherited);
    else if(!run && (own.task_learning_deny_refs || own.task_learning_unresolved))msg.task_learning_unresolved=true;
  }
  const layout = conversationLayout(uid, cid);
  const file = layout.messageFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (stableId) {
    const sameTurn = stableId === 'projected-turn'
      ? (row: GroupMessage, next: GroupMessage) => row.from === next.from && row.turn_id === next.turn_id
      : undefined;
    const result = await appendJsonlByIdIdempotent<GroupMessage>(
      file, msg, sameTurn ?? matchesStableMessage, isCurrent, authorize, sameTurn,
    );
    if (!result.inserted) return result.record;
  } else if (authorize) {
    // A native form result is source-owned before publication, not just when
    // its later receipt settles. Refresh after the line-lock wait and retain
    // a synchronous fence through append and exact locked readback.
    let fence: void | (()=>void);
    const authorizeWrite=async()=>{fence=await authorize();if(typeof fence==='function')fence();};
    const current=()=>{if(isCurrent&&!isCurrent())throw new Error('inbound lifecycle changed');if(typeof fence==='function')fence();return true;};
    const record:GroupMessage=JSON.parse(JSON.stringify(msg));
    await appendJsonlAtomic<GroupMessage>(file,record,{
      authorize:authorizeWrite,isCurrent:current,
      findExisting(rows){
        const matches:number[]=[];
        rows.forEach((row,index)=>{if(row&&typeof row==='object'&&'id' in row&&row.id===record.id)matches.push(index);});
        if(matches.length>1 || matches.length===1&&!isDeepStrictEqual(rows[matches[0]],record))throw new Error('native form result append identity/content conflict');
        return matches[0];
      },
    });
  } else {
    await appendJsonlAtomic<GroupMessage>(file, msg, { isCurrent });
  }
  if (isCurrent && !isCurrent()) throw new Error('inbound lifecycle changed');
  // 指挥官发言在落盘时顺手标记到 members.json（commander_spoken）。
  // 展示路径（工作空间任务列表等）据此跳过整份 jsonl 的正则扫描；
  // 老数据由读取侧懒补记。失败不阻断消息落盘流程。
  if (msg.from === 'commander') {
    try {
      const { markCommanderSpoken } = await import('./state');
      await markCommanderSpoken(uid, cid, layout.projectId);
    } catch (err) {
      log.warn('markCommanderSpoken failed', {
        uid,
        cid,
        error: (err as Error)?.message,
      });
    }
  }
  // Stamp `updated_at` on this cid's _index.json row so the sidebar can sort
  // by real last-activity time rather than file mtime (which sync clobbers
  // when pulling from another device — see chats.ts::listConversations).
  // Dynamic import to avoid the chats ↔ group_chat circular dep.
  try {
    if (skipConversationActivityBump) return null;
    const chats = await import("../chats");
    await chats.bumpConversationActivity(
      uid,
      cid,
      msg.ts,
      participantActivity,
      layout.projectId,
      isCurrent,
    );
  } catch (err) {
    log.warn("bumpConversationActivity failed", {
      uid,
      cid,
      error: (err as Error)?.message,
    });
  }
  return null;
}
