import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../../src/domain/sqlite-values';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
const prefix='/api/team-coordinator/v1/executive';
function setup(){
 const store=new CeoExecutiveSettingsStore(':memory:');
 const app=new Hono();
 registerCeoExecutiveSettingsRoutes(app,c=>c.req.header('x-test-owner')==='yes',store);
 const req=(path:string,method='GET',body?:unknown)=>app.request(prefix+path,{method,headers:{'x-test-owner':'yes','Content-Type':'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{})});
 return {store,app,req};
}
test('invalid schedule patches fail atomically rather than silently reverting to defaults',async()=>{
 const {store,req}=setup();
 try{
  for(const body of [{nudgeIntervalsMinutes:[5,'bad']},{nudgeIntervalsMinutes:[]},{nudgeIntervalsMinutes:[4]},{nudgeIntervalsMinutes:[5.5]},{digestTimes:['25:00']},{digestTimes:[]},{quietStartHour:24},{autoFollowUpEnabled:'false'}]){
   expect((await req('/ceo-settings','PUT',body)).status).toBe(400);
   expect(store.getSettings().updatedAt).toBe(0);
  }
 }finally{store.close()}
});
test('dashboard mutations enforce owner access, persistent success and stale record boundaries',async()=>{
 const {store,app,req}=setup();
 try{
  expect((await app.request(prefix+'/ceo-settings')).status).toBe(401);
  expect((await req('/ceo-settings','PUT',{ceoPhone:'+12025550100',executionMode:'direct',autoFollowUpEnabled:true,nudgeIntervalsMinutes:[30,60],digestTimes:['09:30'],quietStartHour:22,quietEndHour:8})).status).toBe(200);
  expect(store.getSettings().nudgeIntervalsMinutes).toEqual([30,60]);
  expect((await req('/roster','PUT',{name:'Fixture',phone:'abc12025550101'})).status).toBe(400);
  const memberRaw:unknown=await (await req('/roster','PUT',{name:'Fixture',phone:'+12025550101',role:'Design'})).json();
  const memberId=isRecord(memberRaw)&&isRecord(memberRaw.member)&&typeof memberRaw.member.id==='string'?memberRaw.member.id:'';
  expect(memberId).not.toBe('');
  expect(store.listRoster()).toHaveLength(1);
  expect((await req('/roster/'+memberId,'DELETE')).status).toBe(200);
  expect((await req('/roster/'+memberId,'DELETE')).status).toBe(404);
  const chatId='12025550101@s.whatsapp.net';
  store.upsertFollowUpThread({chatId,taskSummary:'Fixture',ceoChatId:'12025550100@s.whatsapp.net'});
  expect((await req('/followups/'+encodeURIComponent(chatId)+'/snooze','POST',{hours:0})).status).toBe(400);
  expect((await req('/followups/'+encodeURIComponent(chatId)+'/snooze','POST',{hours:24})).status).toBe(200);
  expect(store.getFollowUpThread(chatId)?.snoozedUntil).toBeGreaterThan(Date.now());
  store.updateFollowUpThreadState(chatId,{state:'escalated',nextNudgeAt:null});
  expect((await req('/followups/'+encodeURIComponent(chatId)+'/acknowledge','POST',{})).status).toBe(200);
  expect(store.getFollowUpThread(chatId)?.ceoAckAt).toBeGreaterThan(0);
  expect((await req('/followups/'+encodeURIComponent('missing@s.whatsapp.net')+'/acknowledge','POST',{})).status).toBe(404);
  expect((await req('/followups/'+encodeURIComponent(chatId)+'/complete','POST',{})).status).toBe(200);
  expect(store.getFollowUpThread(chatId)?.status).toBe('completed');
  expect((await req('/followups/'+encodeURIComponent(chatId)+'/snooze','POST',{hours:24})).status).toBe(409);
  const conflict=store.createConflict({threadChatId:chatId,summary:'Fixture',status:'open',options:[{key:'A',label:'Wait'},{key:'B',label:'Escalate'}]});
  expect((await req('/conflicts/'+conflict.id+'/resolve','POST',{resolution:'Wait'})).status).toBe(200);
  expect(store.getConflict(conflict.id)?.resolution).toBe('Wait');
  expect((await req('/conflicts/'+conflict.id+'/resolve','POST',{resolution:'Escalate'})).status).toBe(409);
 }finally{store.close()}
});

test('follow-up and conflict pages filter before pagination and return real totals',async()=>{
 const {store,req}=setup();
 try{
  for(let n=0;n<23;n++){
   const chatId='qa-'+n;
   store.upsertFollowUpThread({chatId,taskSummary:'Fixture '+n,ceoChatId:'qa-owner'},1000+n);
   store.createConflict({id:'qa-conflict-'+n,threadChatId:chatId,summary:'Fixture',status:'open'},1000+n);
  }
  store.updateFollowUpThreadState('qa-22',{status:'completed',state:'completed'});
  const first=await req('/followups?status=active&limit=20');
  expect(first.status).toBe(200);
  const pageRaw:unknown=await first.json();
  if(!isRecord(pageRaw)||!Array.isArray(pageRaw.items))throw new Error('Expected page object');
  expect(pageRaw.total).toBe(22);expect(pageRaw.items).toHaveLength(20);expect(pageRaw.nextOffset).toBe(20);
  const nextRaw:unknown=await (await req('/followups?status=active&limit=20&offset=20')).json();
  if(!isRecord(nextRaw)||!Array.isArray(nextRaw.items))throw new Error('Expected next page object');
  expect(nextRaw.items).toHaveLength(2);expect(nextRaw.nextOffset).toBeNull();
  const allChatIds=[...pageRaw.items,...nextRaw.items].map(x=>isRecord(x)&&typeof x.chatId==='string'?x.chatId:'');
  expect(new Set(allChatIds).size).toBe(22);
  const conflictsRaw:unknown=await (await req('/conflict-page?limit=20')).json();
  if(!isRecord(conflictsRaw)||!Array.isArray(conflictsRaw.items))throw new Error('Expected conflicts page object');
  expect(conflictsRaw.total).toBe(23);expect(conflictsRaw.items).toHaveLength(20);expect(conflictsRaw.nextOffset).toBe(20);
  expect((await req('/followups?status=active&offset=-1')).status).toBe(400);
 }finally{store.close()}
});
