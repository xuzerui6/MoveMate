import { randomUUID } from 'node:crypto';
import {onlineCutoff} from '../gym/online';
import { pool, withTransaction, afterCommit } from '../db';
import { ForbiddenError, InvalidStateError, NotFoundError, ValidationError } from '../utils/errors';
import { pushToUser, broadcastToGame } from '../websocket/notification.handler';
import extended from '../gym/new-recognition.json';
import {isExtendedRecognition,requireRecognitionVersion,requireStrategyVersion} from '../gym/recognition-version';
import * as BossFight from './boss-fight.service';
import {SOUVENIR_CATALOG,SR_ALT_TIER1_SESSIONS,isTier1Movement,unlockedOutfitsMap,MOVEMENT_TUNING} from '../utils/avatar-shared';
import {parseStoredLook,unlockedPartsMap,validateAvatarLook} from '../utils/avatar-parts';

export const CAMERA_TYPES = new Set(['squat','jumping_jack','high_knees','push_up',...Object.keys(extended)]);
// Types whose trackers count every rep on exactly one side and report
// leftReps/rightReps in the score accumulator (their sum always equals reps).
// Side counts are accepted — and required to add up — only for these types.
export const SIDE_COUNT_TYPES = new Set(['standing_leg_curl','one_arm_row','mountain_climber','split_squat']);
export const SPORT_RATES: Record<string, number> = { running: 3, swimming: 3, basketball: 2, badminton: 2, soccer: 2, volleyball: 2, tennis: 2, table_tennis: 2, dance: 2, taekwondo: 2 };
export function calculateXp(type: string, seconds: number, reps: number, source: string): number {
  if (source === 'demo') return 0;
  if (CAMERA_TYPES.has(type) && source === 'camera') return Math.min(reps, maxCameraReps(type, seconds)) * 2;
  return Math.floor(seconds * (SPORT_RATES[type] || 1) / 60);
}
/** 摄像头计数合理性上限：沿用打怪调参的人体极限速率（次/秒），
 * 未列入调参表的动作默认 2 次/秒；按服务端有效运动时长换算，
 * 另加 10 次余量覆盖断网补传的突发上报。超过上限的次数不产生 XP。 */
export const XP_REPS_SLACK = 10;
export const XP_DEFAULT_MAX_REPS_PER_SEC = 2;
export function maxCameraReps(type: string, seconds: number): number {
  const rate = (MOVEMENT_TUNING as Record<string, { maxRepsPerSec: number }>)[type]?.maxRepsPerSec ?? XP_DEFAULT_MAX_REPS_PER_SEC;
  return Math.floor(Math.max(0, seconds) * rate) + XP_REPS_SLACK;
}
export function progress(totalXp: number) {
  let level = 1, xp = totalXp;
  while (xp >= 300 + (level - 1) * 100) { xp -= 300 + (level - 1) * 100; level++; }
  return { level, xp };
}
const equipment = ['penguin_hood', 'sunset_bandana', 'ocean_wave_top', 'purple_star_shorts', 'comet_running_shoes', 'sakura_gloves', 'shiba_bottle', 'emerald_star_medal'];
const slots: Record<string, string[]> = { head: ['penguin_hood','sunset_bandana'], top:['ocean_wave_top'], bottom:['purple_star_shorts'], shoes:['comet_running_shoes'], gloves:['sakura_gloves'], prop:['shiba_bottle'], badge:['emerald_star_medal'] };
const defaultEquipment = { head:'penguin_hood', top:'ocean_wave_top', bottom:'purple_star_shorts', shoes:'comet_running_shoes', prop:'shiba_bottle', badge:'emerald_star_medal' };
export interface SessionRow { id:string; user_id:number; game_id:number|null; sport_type:string; source:string; status:string; active_since:string|null; effective_ms:number; reps:number; metrics:string; xp:number; settled:number; created_at:string; ended_at:string|null; workout_id?:string }
function elapsed(row: SessionRow, now = Date.now()) { return Number(row.effective_ms) + (row.status === 'running' && row.active_since ? Math.max(0, onlineCutoff(row,now) - Date.parse(row.active_since)) : 0); }
/** Median of per-rep values (middle value; mean of the two middle values for an
 * even count). Mirrors the client tracker: a hammer-curl set's symmetry axis
 * aggregates its recorded per-rep symmetry values by median, not by mean. */
function medianOf(values: number[]): number { const sorted=[...values].sort((a,b)=>a-b);const mid=Math.floor(sorted.length/2);return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2; }
function decode<T>(raw: string, fallback: T): T { try { return JSON.parse(raw); } catch { return fallback; } }
/** Step-3 scoring contract: per-axis assessability states the client may
 * attach to a session (top level) or a plan set score. Validated strictly —
 * an axis is numeric, a timing category, per-side depth bands, or
 * unassessable with a whitelisted reason; anything else is rejected like
 * any other malformed score field, so a stored record can never smuggle a
 * presentation the consumers do not know how to render. */
const AXIS_STATE_REASONS = ['view','single-side','no-bilateral-evidence','framing','control','channel'];
const SYNC_CATEGORIES = ['sync','slight','alternating'];
const DEPTH_BANDS = ['below','shoulder','over'];
export function cleanAxisAssessment(value:any) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('评分轴状态无效');
  const out:any = {};
  for (const key of ['depth','stability','trunk','symmetry']) {
    const state = value[key];
    if (!state || typeof state !== 'object') throw new ValidationError('评分轴状态无效');
    if (state.kind === 'numeric') out[key] = { kind: 'numeric' };
    else if (state.kind === 'unassessable' && AXIS_STATE_REASONS.includes(state.reason)) out[key] = { kind: 'unassessable', reason: state.reason };
    else if (state.kind === 'category' && SYNC_CATEGORIES.includes(state.category)) out[key] = { kind: 'category', category: state.category };
    else if (state.kind === 'bands') {
      const bands:any = { kind: 'bands' };
      for (const side of ['left','right']) if (state[side] !== undefined) { if (!DEPTH_BANDS.includes(state[side])) throw new ValidationError('评分轴状态无效'); bands[side] = state[side]; }
      out[key] = bands;
    } else throw new ValidationError('评分轴状态无效');
  }
  return out;
}
/** Step-3 front-raise evidence: per-side tallies of scored reps per depth
 * band. Counts are bounded by the set's scored rep count, like every other
 * accumulator sum. */
export function cleanDepthBandCounts(value:any, count:number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('评分累计值无效');
  const out:any = {};
  for (const side of ['left','right']) {
    if (value[side] === undefined) continue;
    if (!value[side] || typeof value[side] !== 'object' || Array.isArray(value[side])) throw new ValidationError('评分累计值无效');
    const tally:any = {};
    for (const band of DEPTH_BANDS) {
      const n = value[side][band];
      if (n === undefined) continue;
      if (!Number.isInteger(n) || n < 0 || n > count) throw new ValidationError('评分累计值无效');
      tally[band] = n;
    }
    out[side] = tally;
  }
  return out;
}
export function sessionView(row: SessionRow) {
  return { id:row.id, workoutId:row.workout_id||undefined, gameId:row.game_id, sportType:row.sport_type, source:row.source, status:row.status, effectiveSeconds:Math.floor(elapsed(row)/1000), reps:row.reps, xpEarned:row.xp, settled:Boolean(row.settled), startTime:row.created_at, endTime:row.ended_at, metrics:decode(row.metrics,{}) };
}
async function owned(id:string, userId:number):Promise<SessionRow> {
  const row = (await pool.query<SessionRow>('SELECT s.*,w.id AS workout_id FROM sport_sessions s LEFT JOIN gym_workouts w ON w.sport_session_id=s.id WHERE s.id=$1 AND s.user_id=$2',[id,userId])).rows[0];
  if (!row) throw new NotFoundError('运动记录不存在');
  return row;
}
async function ensureGame(row: Pick<SessionRow,'game_id'|'user_id'>) {
  if (!row.game_id) return;
  const game = (await pool.query('SELECT g.status,gm.checked_in_at FROM games g JOIN game_members gm ON gm.game_id=g.id WHERE g.id=$1 AND gm.user_id=$2 AND gm.left_at IS NULL',[row.game_id,row.user_id])).rows[0];
  if (!game?.checked_in_at) throw new ForbiddenError('请先签到后开始运动');
  if (game.status !== 'in_progress') throw new InvalidStateError('活动开始后才能计时');
}
export async function createSession(userId:number, data:{ id?:string; sportType:string; source:string; gameId?:number; recognitionStrategy?:string }, recognitionVersion?:unknown) {
  return withTransaction(async () => {
    if(data.recognitionStrategy!=null&&!['legacy','adaptive-v1'].includes(data.recognitionStrategy))throw new ValidationError('识别策略无效');
    if(data.recognitionStrategy==='adaptive-v1'&&data.source!=='camera')throw new ValidationError('新版识别仅适用于真实摄像头');
    requireStrategyVersion(data.recognitionStrategy,recognitionVersion);
    if(data.source!=='timer')requireRecognitionVersion(data.sportType,recognitionVersion);
    const id = data.id || randomUUID();
    const old = (await pool.query<SessionRow>('SELECT * FROM sport_sessions WHERE id=$1',[id])).rows[0];
    if (old) {
      if (old.user_id !== userId) throw new ForbiddenError();
      if (old.source!==data.source || old.game_id!==(data.gameId||null) || (!data.gameId && old.sport_type!==data.sportType)) throw new InvalidStateError('运动记录的动作与来源不可更改');
      if((decode<any>(old.metrics,{}).recognitionStrategy||'legacy')!==(data.recognitionStrategy||'legacy'))throw new InvalidStateError('运动记录的识别策略不可改变');
      return sessionView(old);
    }
    if ((await pool.query('SELECT id FROM sport_sessions WHERE user_id=$1 AND status IN (\'running\',\'paused\')',[userId])).rowCount) throw new InvalidStateError('你已有运动记录，请先结束或恢复');
    let sport = data.sportType;
    if (data.gameId) {
      await ensureGame({game_id:data.gameId,user_id:userId});
      if (data.source !== 'timer') throw new ValidationError('组局使用个人计时');
      sport = (await pool.query('SELECT sport_type FROM games WHERE id=$1',[data.gameId])).rows[0].sport_type;
      if ((await pool.query('SELECT id FROM sport_sessions WHERE game_id=$1 AND user_id=$2',[data.gameId,userId])).rowCount) throw new InvalidStateError('已有该活动运动记录，请继续原记录');
    }
    if (!['camera','timer','demo'].includes(data.source)) throw new ValidationError('运动来源无效');
    if (data.source !== 'timer' && !CAMERA_TYPES.has(sport)) throw new ValidationError('不支持该摄像头动作');
    const now = new Date().toISOString();
    const row = (await pool.query<SessionRow>('INSERT INTO sport_sessions(id,user_id,game_id,sport_type,source,created_at,active_since,metrics) VALUES($1,$2,$3,$4,$5,$6,$6,$7) RETURNING *',[id,userId,data.gameId || null,sport,data.source,now,JSON.stringify({recognitionStrategy:data.recognitionStrategy||'legacy'})])).rows[0];
    await pool.query('INSERT INTO sport_intervals(session_id,started_at) VALUES($1,$2)',[id,now]);
    changed(row);
    return sessionView(row);
  });
}
function changed(row: SessionRow) {
  afterCommit(() => {
    if (row.game_id) broadcastToGame(row.game_id,'game_update',{gameId:row.game_id,changes:{sportSession:true}});
    return pushToUser(row.user_id,{id:0,type:'motion_changed',title:'',content:'',gameId:row.game_id,createdAt:new Date().toISOString()});
  });
}
function cleanMetrics(data:any, previous:any={}) {
  const out:any = { ...previous };
  if(data.recognitionStrategy!=null){if(!['legacy','adaptive-v1'].includes(data.recognitionStrategy))throw new ValidationError('识别策略无效');if((previous.recognitionStrategy||'legacy')!==data.recognitionStrategy)throw new InvalidStateError('本次运动识别策略不可改变');out.recognitionStrategy=data.recognitionStrategy;}
  for (const key of ['formScore','perfectReps','averageBpm','maxBpm','currentBpm','zone1Seconds','zone2Seconds','zone3Seconds','zone4Seconds','zone5Seconds','conversationTurnCount']) {
    const value = data?.[key];
    if (value === null) out[key]=null;
    else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = key === 'formScore' ? Math.min(100,value) : Math.min(100000,value);
  }
  if ('heartRateSource' in data) out.heartRateSource = data.heartRateSource === 'ble' ? 'ble' : null;
  if (data.axisAssessment != null) out.axisAssessment = cleanAxisAssessment(data.axisAssessment);
  for(const key of ['formBreakdown','correctionCounts']) {
    if (!data?.[key] || typeof data[key] !== 'object') continue;
    out[key] = { ...previous[key] };
    for(const field of (key === 'formBreakdown' ? ['depth','stability','trunk','symmetry'] : ['out_of_frame','insufficient_depth','knee_instability','excessive_trunk_lean','asymmetry','insufficient_range','unstable_movement','body_alignment','poor_coordination'])) {
      if (!(field in data[key])) continue;
      const n = data[key][field];out[key][field]=typeof n === 'number' && Number.isFinite(n) ? Math.max(0,Math.min(key === 'formBreakdown' ? 100 : 100000,n)) : 0;
    }
  }
  if (data.scoreAccumulator != null) {
    const acc=data.scoreAccumulator;
    if (!acc || !Number.isInteger(acc.count) || acc.count<0 || acc.count>100000) throw new ValidationError('评分累计次数无效');
    out.scoreAccumulator={count:acc.count};
    for(const key of ['leftReps','rightReps'])if(acc[key]!==undefined){if(!Number.isInteger(acc[key])||acc[key]<0||acc[key]>100000)throw new ValidationError('左右动作次数无效');out.scoreAccumulator[key]=acc[key];}
    for(const key of ['total','depth','stability','trunk','symmetry']) {
      const n=acc[key];
      if(typeof n!=='number'||!Number.isFinite(n)||n<0||n>acc.count*100)throw new ValidationError('评分累计值无效');
      out.scoreAccumulator[key]=n;
    }
    // Per-rep symmetry values (hammer curls, recorded by the client tracker):
    // validated and stored with the accumulator, and the set symmetry below is
    // their median — without this the stored record would silently revert the
    // axis to the mean of the symmetry sum on every sync.
    let symmetryMedian:number|null=null;
    if(acc.symmetryValues!==undefined){
      if(!Array.isArray(acc.symmetryValues)||acc.symmetryValues.length>acc.count||acc.symmetryValues.some((n:unknown)=>typeof n!=='number'||!Number.isFinite(n)||n<0||n>100))throw new ValidationError('评分累计值无效');
      out.scoreAccumulator.symmetryValues=[...acc.symmetryValues];
      if(acc.symmetryValues.length)symmetryMedian=Math.round(medianOf(acc.symmetryValues));
    }
    // Step-3 evidence fields (hammer peak-timing offsets, front-raise band
    // tallies): stored verbatim with the accumulator so a restored set can
    // present the timing category / per-side bands the live tracker showed,
    // instead of silently reverting those axes to numbers.
    if(acc.symmetryOffsetsMs!==undefined){
      if(!Array.isArray(acc.symmetryOffsetsMs)||acc.symmetryOffsetsMs.length>acc.count||acc.symmetryOffsetsMs.some((n:unknown)=>typeof n!=='number'||!Number.isFinite(n)||n<0||n>10000))throw new ValidationError('评分累计值无效');
      out.scoreAccumulator.symmetryOffsetsMs=[...acc.symmetryOffsetsMs];
    }
    if(acc.depthBandCounts!==undefined)out.scoreAccumulator.depthBandCounts=cleanDepthBandCounts(acc.depthBandCounts,acc.count);
    if(acc.axisAssessment!==undefined)out.scoreAccumulator.axisAssessment=cleanAxisAssessment(acc.axisAssessment);
    out.formScore=acc.count?Math.round(acc.total/acc.count):0;
    out.formBreakdown=Object.fromEntries(['depth','stability','trunk','symmetry'].map(k=>[k,k==='symmetry'&&symmetryMedian!==null?symmetryMedian:acc.count?Math.round(acc[k]/acc.count):0]));
  }
  return out;
}
async function settle(row: SessionRow, eligible = true) {
  if (row.settled) return row;
  const seconds = Math.floor(Number(row.effective_ms)/1000);
  if (row.source === 'camera' && CAMERA_TYPES.has(row.sport_type)) {
    const capped = maxCameraReps(row.sport_type, seconds);
    if (row.reps > capped) {
      // 只封顶 XP，不改写已存次数：打怪换绑的基准、统计与分析都以原始累计为准，
      // 改写会把旧计数的贡献算错；可疑结算记一条日志留证。
      console.warn('[motion] suspicious settle capped', JSON.stringify({ userId: row.user_id, sessionId: row.id, sportType: row.sport_type, reps: row.reps, effectiveSeconds: seconds, cappedReps: capped }));
    }
  }
  const xp = eligible ? calculateXp(row.sport_type,seconds,row.reps,row.source) : 0;
  await pool.query('INSERT INTO motion_profiles(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',[row.user_id]);
  const inserted = await pool.query('INSERT INTO xp_ledger(session_id,user_id,xp,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(session_id) DO NOTHING RETURNING session_id',[row.id,row.user_id,xp,new Date().toISOString()]);
  if (inserted.rowCount) await pool.query('UPDATE motion_profiles SET total_xp=total_xp+$2 WHERE user_id=$1',[row.user_id,xp]);
  return (await pool.query<SessionRow>('UPDATE sport_sessions SET settled=1,xp=$2 WHERE id=$1 RETURNING *',[row.id,xp])).rows[0];
}
async function closeInterval(row:SessionRow, cutoff:number) {
  if(row.status !== 'running') return;
  cutoff=onlineCutoff(row,cutoff);
  await pool.query('UPDATE sport_intervals SET ended_at=$2,effective_ms=$3 WHERE session_id=$1 AND ended_at IS NULL',
    [row.id,new Date(cutoff).toISOString(),row.active_since ? Math.max(0,cutoff-Date.parse(row.active_since)) : 0]);
}
export async function sessionAction(id:string,userId:number,action:'pause'|'resume'|'finish'|'progress',data:any={},fromPlan=false,recognitionVersion?:unknown) {
  return withTransaction(async () => {
    let row = await owned(id,userId);
    if(row.source==='camera'&&(action==='resume'||action==='progress'||data.reps!=null||data.scoreAccumulator!=null)){requireStrategyVersion(decode<any>(row.metrics,{}).recognitionStrategy,recognitionVersion);requireStrategyVersion(data.recognitionStrategy,recognitionVersion);}
    if(row.source!=='timer'&&(action==='resume'||action==='progress'||data.reps!=null||data.scoreAccumulator!=null))requireRecognitionVersion(row.sport_type,recognitionVersion);
    if(row.workout_id && !fromPlan)throw new InvalidStateError('请从计划训练页面操作本次运动');
    if (row.settled) { if (action === 'finish') return sessionView(row); throw new InvalidStateError('运动已结算'); }
    if (row.game_id) await ensureGame(row);
    const now = new Date().toISOString();
    if (action === 'resume') {
      if (row.status !== 'running') {
        if ((await pool.query('SELECT id FROM sport_sessions WHERE user_id=$1 AND id!=$2 AND status IN (\'running\',\'paused\')',[userId,id])).rowCount) throw new InvalidStateError('请先结束另一项运动');
      }
    }
    if (action === 'resume' && row.status !== 'running') {
      row = (await pool.query<SessionRow>('UPDATE sport_sessions SET status=\'running\',active_since=$2,ended_at=NULL WHERE id=$1 RETURNING *',[id,now])).rows[0];
      await pool.query('INSERT INTO sport_intervals(session_id,started_at) VALUES($1,$2)',[id,now]);
    }
    if (action === 'pause' && row.status === 'running') {
      await closeInterval(row,Date.parse(now));
      row = (await pool.query<SessionRow>('UPDATE sport_sessions SET status=\'paused\',effective_ms=$2,active_since=NULL WHERE id=$1 RETURNING *',[id,elapsed(row,Date.parse(now))])).rows[0];
    }
    if (['pause','resume','progress','finish'].includes(action)) {
      if (data.reps != null && (!Number.isInteger(data.reps) || data.reps < 0 || data.reps > 100000)) throw new ValidationError('动作次数无效');
      const reps = row.source === 'timer' ? 0 : Math.max(row.reps,data.reps || 0);
      const oldMetrics=decode<any>(row.metrics,{});
      const stale=row.source!=='timer' && data.reps!=null && data.reps<row.reps;
      const cleaned=stale?oldMetrics:cleanMetrics(data,oldMetrics);
      if(cleaned.scoreAccumulator && (isExtendedRecognition(row.sport_type)||cleaned.recognitionStrategy==='adaptive-v1'?cleaned.scoreAccumulator.count>reps:cleaned.scoreAccumulator.count!==reps))throw new ValidationError('评分累计次数与动作次数不一致');
      const acc=cleaned.scoreAccumulator;
      if(SIDE_COUNT_TYPES.has(row.sport_type)&&reps>0&&(!acc||(acc.leftReps||0)+(acc.rightReps||0)!==reps))throw new ValidationError('左右次数与总次数不一致');
      if(!SIDE_COUNT_TYPES.has(row.sport_type)&&(acc?.leftReps!==undefined||acc?.rightReps!==undefined))throw new ValidationError('该动作不支持左右计数');
      if(fromPlan && data.planSquatReps!=null)cleaned.planSquatReps=data.planSquatReps;
      const metrics=JSON.stringify(cleaned);
      if (action !== 'finish') row = (await pool.query<SessionRow>('UPDATE sport_sessions SET reps=$2,metrics=$3 WHERE id=$1 RETURNING *',[id,reps,metrics])).rows[0];
      else {
        await closeInterval(row,Date.parse(now));
        row = (await pool.query<SessionRow>('UPDATE sport_sessions SET status=\'finished\',effective_ms=$2,active_since=NULL,reps=$3,metrics=$4,ended_at=$5 WHERE id=$1 RETURNING *',[id,elapsed(row,Date.parse(now)),reps,metrics,now])).rows[0];
        if (!row.game_id) row = await settle(row);
      }
      // 组队打怪钩子：挂在这次计数上的打怪按服务端账本入账伤害（钩子内部自吞异常，不影响训练）
      if (row.source === 'camera') {
        await BossFight.applySessionProgress(row,(data as any)?.clientTs);
        if (action === 'finish') await BossFight.onSessionFinished(row);
      }
    }
    changed(row); return sessionView(row);
  });
}
export async function activeSession(userId:number) {
  const row = (await pool.query<SessionRow>('SELECT s.*,w.id AS workout_id FROM sport_sessions s LEFT JOIN gym_workouts w ON w.sport_session_id=s.id WHERE s.user_id=$1 AND s.status IN (\'running\',\'paused\')',[userId])).rows[0];
  return row ? sessionView(row) : null;
}
export async function settleGameSessions(game:any) {
  const members = (await pool.query('SELECT * FROM game_members WHERE game_id=$1 AND left_at IS NULL',[game.id])).rows;
  const checked = members.filter(m=>m.checked_in_at).length;
  const sessions = (await pool.query<SessionRow>('SELECT * FROM sport_sessions WHERE game_id=$1',[game.id])).rows;
  const cutoff = game.completed_at ? new Date(game.completed_at).getTime() : Date.now();
  const now = new Date(cutoff).toISOString();
  const notifications:any[] = [];
  for(let row of sessions) {
    if (row.settled) continue;
    const member = members.find(m=>Number(m.user_id) === row.user_id);
    const eligible = checked >= 2 && member?.checked_in_at && (row.user_id === game.host_id || member.attendance_confirmed_at);
    const plan=(await pool.query('SELECT id,cursor FROM gym_workouts WHERE sport_session_id=$1',[row.id])).rows[0];
    if(plan){
      await pool.query("UPDATE gym_sets SET seconds=seconds+$2,status='completed' WHERE workout_id=$1 AND status='working'",[plan.id,row.status==='running'&&row.active_since?Math.max(0,Math.floor((onlineCutoff(row,cutoff)-Date.parse(row.active_since))/1000)):0]);
      const sets=(await pool.query("SELECT data,reps,input_mode,score FROM gym_sets WHERE workout_id=$1 AND status='completed'",[plan.id])).rows.filter(s=>s.input_mode==='camera');
      const count=sets.reduce((n,s)=>n+(decode<any>(s.score,{}).count||0),0),total=sets.reduce((n,s)=>n+(decode<any>(s.score,{}).total||0),0);
      row.metrics=JSON.stringify({...decode<any>(row.metrics,{}),formScore:count?Math.round(total/count):0,planSquatReps:sets.filter(s=>decode<any>(s.data,{}).exercise?.cameraType==='squat').reduce((n,s)=>n+s.reps,0)});
      await pool.query('UPDATE sport_sessions SET metrics=$2 WHERE id=$1',[row.id,row.metrics]);
      await pool.query("UPDATE gym_workouts SET phase='finished',rest_until=NULL,version=version+1 WHERE id=$1",[plan.id]);
    }
    await closeInterval(row,cutoff);
    row=(await pool.query<SessionRow>('UPDATE sport_sessions SET status=\'finished\',effective_ms=$2,active_since=NULL,ended_at=COALESCE(ended_at,$3) WHERE id=$1 RETURNING *',[row.id,elapsed(row,cutoff),now])).rows[0];
    row=await settle(row,Boolean(eligible));changed(row);
    notifications.push({user_id:row.user_id,game_id:game.id,type:'reward_granted',title:'运动结算完成',content:`本次有效运动 ${Math.floor(row.effective_ms/1000)} 秒，获得 ${row.xp} XP${eligible ? '' : '（未满足到场确认条件）'}`});
  }
  for (const member of members) {
    if (!member.checked_in_at || (Number(member.user_id)!==game.host_id && !member.attendance_confirmed_at)) continue;
    await pool.query('UPDATE users SET completed_games=completed_games+1,hosted_completed_games=hosted_completed_games+$2 WHERE id=$1',[member.user_id,Number(member.user_id)===game.host_id ? 1 : 0]);
  }
  return notifications;
}
export async function trainingState(userId:number) {
  return withTransaction(async () => {
    await pool.query('INSERT INTO motion_profiles(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING',[userId]);
    const profile=(await pool.query('SELECT * FROM motion_profiles WHERE user_id=$1',[userId])).rows[0];
    const user=(await pool.query('SELECT nickname FROM users WHERE id=$1',[userId])).rows[0];
    const rows=(await pool.query<SessionRow>('SELECT s.*,w.id AS workout_id FROM sport_sessions s LEFT JOIN gym_workouts w ON w.sport_session_id=s.id WHERE s.user_id=$1 ORDER BY s.created_at DESC',[userId])).rows;
    const real=rows.filter(r=>r.settled && r.source!=='demo' && r.xp>0);
    const high=real.filter(r=>Number(decode<any>(r.metrics,{}).formScore || 0)>=90).length;
    const {level,xp}=progress(profile.total_xp);
    // SR 替代路径（附四）：一级可信动作的摄像头训练累计达标也能解锁 SR，与 90+ 路径并行
    const tier1Sessions=real.filter(r=>r.source==='camera' && isTier1Movement(r.sport_type)).length;
    const unlockedOutfits=unlockedOutfitsMap({real:real.length,high,tier1:tier1Sessions,totalXp:profile.total_xp,level});
    const seen=decode<string[]>(profile.seen_outfits,['default']);
    const ownedIds=equipment.filter(id=>id!=='sakura_gloves'||high>0);
    const history=rows.filter(r=>r.status==='finished').map(r=>({ ...decode<any>(r.metrics,{}), id:r.id, workoutId:r.workout_id||undefined,exerciseType:r.sport_type, sportType:r.sport_type, source:r.source, gameId:r.game_id, startTime:r.created_at,endTime:r.ended_at,durationSeconds:Math.floor(r.effective_ms/1000),reps:r.reps,targetReps:20,formScore:Number(decode<any>(r.metrics,{}).formScore||0),xpEarned:r.xp,settled:Boolean(r.settled),unlocked:[],unlockedOutfits:[] }));
    const souvenirRows=(await pool.query<{item_id:string;granted_at:string}>('SELECT item_id,granted_at FROM avatar_souvenirs WHERE user_id=$1 ORDER BY granted_at',[userId])).rows;
    const souvenirs=souvenirRows.map(r=>({item_id:r.item_id,name:SOUVENIR_CATALOG[r.item_id]?.name||r.item_id,granted_at:r.granted_at}));
    const unlockedParts=unlockedPartsMap({real:real.length,high,tier1:tier1Sessions,totalXp:profile.total_xp,level},souvenirRows.map(r=>r.item_id));
    const avatarLook=parseStoredLook(profile.avatar_look,profile.active_outfit);
    return {nickname:user.nickname,age:profile.age,totalXp:profile.total_xp,xp,level,avatarGender:profile.avatar_gender,activeOutfit:profile.active_outfit,avatarLook,unlockedParts,unlockedOutfits,seenOutfits:seen,newlyUnlockedOutfits:Object.keys(unlockedOutfits).filter(k=>(unlockedOutfits as any)[k]&&!seen.includes(k)),equipped:{...defaultEquipment,...decode(profile.equipped,{})},ownedEquipment:ownedIds,completedWorkoutCount:real.length,workouts:real.length,highScoreWorkoutCount:high,srAlternative:{tier1CameraSessions:tier1Sessions,required:SR_ALT_TIER1_SESSIONS,unlocked:tier1Sessions>=SR_ALT_TIER1_SESSIONS},souvenirs,totalSquats:real.reduce((sum,r)=>sum+(r.sport_type==='squat'?r.reps:decode<any>(r.metrics,{}).planSquatReps||0),0),history,sessions:rows.map(sessionView)};
  });
}
export async function updateAvatar(userId:number,data:any) {
  return withTransaction(async()=>{
    const state=await trainingState(userId);
    if (data.avatarGender && !['male','female'].includes(data.avatarGender)) throw new ValidationError('形象无效');
    if (data.activeOutfit && (!Object.prototype.hasOwnProperty.call(state.unlockedOutfits,data.activeOutfit) || !(state.unlockedOutfits as any)[data.activeOutfit])) throw new ForbiddenError('套装尚未解锁');
    const equipped={...state.equipped};
    for(const [slot,id] of Object.entries(data.equipped || {})) {
      if(!slots[slot]?.includes(id as string)||!state.ownedEquipment.includes(id as string)) throw new ForbiddenError('装备尚未解锁或部位不匹配');
      (equipped as any)[slot]=id;
    }
    const seen=[...new Set([...state.seenOutfits,...(Array.isArray(data.seenOutfits)?data.seenOutfits.filter((x:any)=>Object.prototype.hasOwnProperty.call(state.unlockedOutfits,x)&&(state.unlockedOutfits as any)[x]):[])])];
    // 分身形象（look）：给了 avatarLook 就整份校验后落库；只改套装时同步派生一份 outfit 口径，
    // 保证新旧两条渲染路径看到的永远是同一个形象。预设位在两种路径间保留不丢。
    let nextLook=state.avatarLook;
    if (data.avatarLook!==undefined) {
      nextLook=validateAvatarLook(data.avatarLook,{unlockedOutfits:state.unlockedOutfits,unlockedParts:state.unlockedParts});
      if (nextLook.mode==='outfit'&&nextLook.outfit) data={...data,activeOutfit:nextLook.outfit};
    } else if (data.activeOutfit) {
      nextLook=validateAvatarLook({mode:'outfit',outfit:data.activeOutfit,presets:state.avatarLook.presets||[]},{unlockedOutfits:state.unlockedOutfits,unlockedParts:state.unlockedParts});
    }
    await pool.query('UPDATE motion_profiles SET avatar_gender=$2,active_outfit=$3,equipped=$4,seen_outfits=$5,avatar_look=$6 WHERE user_id=$1',[userId,data.avatarGender||state.avatarGender,data.activeOutfit||state.activeOutfit,JSON.stringify(equipped),JSON.stringify(seen),JSON.stringify(nextLook)]);
    return trainingState(userId);
  });
}
