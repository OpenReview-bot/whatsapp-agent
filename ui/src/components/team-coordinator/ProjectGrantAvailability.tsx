import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useLocale} from '../../locale-context';
import { confirmThen } from '../confirm';
import {teamCoordinatorReadApi} from '../../api/team-coordinator';
import {teamAuthorizationApi as api,grantActions,type GrantAction,type Grant,type Participant,type Readiness,type Inspection} from '../../api/team-authorization';

const localDate=(time:number)=>{const d=new Date(time);return new Date(time-d.getTimezoneOffset()*60000).toISOString().slice(0,16)};
interface GrantForm{id:string;revision:number;members:string[];actions:GrantAction[];purpose:string;max:number;start:string;end:string}
const fresh=():GrantForm=>({id:crypto.randomUUID(),revision:0,members:[],actions:[],purpose:'',max:5,start:localDate(Date.now()),end:localDate(Date.now()+86400000)});
const toggle=<T,>(values:T[],value:T)=>values.includes(value)?values.filter(x=>x!==value):[...values,value];
 export function ProjectGrantAvailability({projectId}:{projectId:string}){
  const {tr}=useLocale();
  const [objectives,setObjectives]=useState<string[]>([]),[objective,setObjective]=useState('');
  const [participants,setParticipants]=useState<Participant[]>([]),[now,setNow]=useState(()=>Date.now());
  const [objectiveCursor,setObjectiveCursor]=useState<string|null>(null),[participantCursor,setParticipantCursor]=useState<string|null>(null);
  const [form,setForm]=useState(fresh),[revision,setRevision]=useState(0),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const loadKey=`${projectId}:${revision}`;
  const [readyState,setReadyState]=useState<{key:string;value:Readiness|null}>({key:'',value:null});
  const ready=readyState.key===loadKey?readyState.value:null;
 const grantKey=`${projectId}:${objective}:${revision}`;
 const [grantsState,setGrantsState]=useState<{
  key:string;grants:Grant[];grantCursor:string|null;policy:number|null;
  history:{grant:Grant;items:Grant[];nextCursor:number|null}|null;
  inspection:{grantId:string;value:Inspection}|null;
 }>({key:'',grants:[],grantCursor:null,policy:null,history:null,inspection:null});
 const currentGrants=grantsState.key===grantKey?grantsState:null;
 const grants=currentGrants?.grants??[];
 const grantCursor=currentGrants?.grantCursor??null;
 const policy=currentGrants?.policy??null;
 const history=currentGrants?.history??null;
 const inspection=currentGrants?.inspection??null;
 const operation=useRef<AbortController|null>(null);
 useEffect(()=>()=>operation.current?.abort(),[]);
 useEffect(()=>{
  const c=new AbortController();
  const loadReadiness=async()=>{
   try{
    const v=await api.readiness(projectId,c.signal);
    if(!c.signal.aborted)setReadyState({key:loadKey,value:v});
   }catch{
    if(!c.signal.aborted)setReadyState({key:loadKey,value:null});
   }
  };
  const loadObjectives=async()=>{
   try{
    const v=await teamCoordinatorReadApi.listObjectives(projectId,{signal:c.signal});
    if(!c.signal.aborted){setObjectives(v.objectives.map(x=>x.id));setObjectiveCursor(v.nextCursor);}
   }catch{
    if(!c.signal.aborted)setError('objectives');
   }
  };
  const loadParticipants=async()=>{
   try{
    const v=await api.participants(projectId,undefined,c.signal);
    if(!c.signal.aborted){setParticipants(v.items);setParticipantCursor(v.nextCursor);}
   }catch{
    if(!c.signal.aborted){setParticipants([]);setParticipantCursor(null);}
   }
  };
  void loadReadiness();
  void loadObjectives();
  void loadParticipants();
  return ()=>c.abort();
 },[projectId,loadKey]);
 useEffect(()=>{
  if(!objective)return undefined;
  const c=new AbortController();
  const run=async()=>{
   try{
    const v=await api.grants(projectId,objective,undefined,c.signal);
    if(!c.signal.aborted){
     setGrantsState({key:grantKey,grants:v.items,grantCursor:v.nextCursor,policy:v.currentPolicyRevision,history:null,inspection:null});
    }
   }catch{
    if(!c.signal.aborted)setError('grants');
   }
  };
  void run();
  return ()=>c.abort();
 },[projectId,objective,grantKey]);
 const act=async(fn:(s:AbortSignal)=>Promise<void>)=>{
  if(operation.current)return;
  const c=new AbortController();operation.current=c;setBusy(true);setError('');setNotice('');
  try{await fn(c.signal)}catch(e){if(!c.signal.aborted)setError(e instanceof Error&&'status' in e&&e.status===409?'conflict':'request')}
  finally{if(operation.current===c){operation.current=null;if(!c.signal.aborted)setBusy(false)}}
 };
 const refresh=()=>{setError('');setNow(Date.now());setRevision(n=>n+1)};
 const update=<K extends keyof typeof form>(key:K,value:typeof form[K])=>{setNow(Date.now());setForm(f=>({...f,[key]:value}))};
 const start=new Date(form.start).getTime(),end=new Date(form.end).getTime();
 const valid=ready?.grants==='ready'&&policy!==null&&!!objective&&form.members.length>0&&form.members.every(id=>participants.some(p=>p.memberId===id&&p.eligible))&&form.actions.length>0&&/^[a-z0-9][a-z0-9_-]{0,63}$/.test(form.purpose)&&Number.isInteger(form.max)&&form.max>=1&&form.max<=100&&Number.isFinite(start)&&Number.isFinite(end)&&start<end&&end>now;
 const submit=(e:FormEvent)=>{e.preventDefault();if(!valid||policy===null)return;void act(async signal=>{
  const g=await api.save({projectId,objectiveId:objective,grantId:form.id,expectedRevision:form.revision,memberIds:form.members,actions:form.actions,purpose:form.purpose,mode:'shadow',maxActions:form.max,startsAt:start,endsAt:end,policyRevision:policy,approvedInstructionIds:[]},signal);
  if(signal.aborted)return;setForm(fresh());setNotice(g.revision===1?'created':'updated');refresh();
 })};
 const reason=(value:string)=>({
  live_effects_disabled:tr('الإرسال الفعلي معطل','Live effects disabled'),
  consent_revoked:tr('الموافقة مسحوبة','Consent revoked'),
  consent_unverified:tr('الموافقة غير موثقة','Consent unverified'),
  identity_changed:tr('تغيرت الهوية','Identity changed'),
  consent_generation_changed:tr('تغير إصدار الموافقة','Consent revision changed'),
  grant_revoked:tr('الصلاحية ملغاة','Grant revoked'),
  grant_expired:tr('انتهت الصلاحية','Grant expired'),
  grant_not_started:tr('لم تبدأ الصلاحية','Grant not started'),
  stale_policy_revision:tr('إصدار السياسة قديم','Stale policy revision'),
  provider_unavailable:tr('واتساب غير متصل','Provider unavailable')
 }[value]??value);
 return <section className="tc-section tc-auth-editor flex flex-col gap-3">
  <div className="tc-executive-toolbar"><h3>{tr('صلاحيات التنفيذ','Permission grants')}</h3><button type="button" className="tc-secondary" disabled={busy} onClick={refresh}>{tr('تحديث الصلاحيات','Refresh grants')}</button></div>
  <output className="tc-state block">{ready?.grants==='ready'?tr('إدارة صلاحيات المراجعة متاحة. الإرسال معطل.','Shadow grant management ready. Live delivery disabled.'):tr('إدارة الصلاحيات غير متاحة للإنشاء حاليًا.','Grant management unavailable for creation.')} {ready&&<span> ({ready.provider}, {ready.policy})</span>}</output>
  {ready?.provider==='binding_required'&&<button className="tc-secondary self-start" disabled={busy} onClick={()=>{confirmThen({title:tr('ربط حساب واتساب المتصل بهذه المساحة؟','Bind the currently connected WhatsApp account to this workspace?'),confirmLabel:tr('ربط الحساب','Bind account'),tone:'default'},()=>{void act(async s=>{await api.bind(s);refresh()})})}}>{tr('ربط حساب واتساب','Bind WhatsApp account')}</button>}
  {ready?.policy==='policy_unavailable'&&<button className="tc-secondary self-start" disabled={busy} onClick={()=>{confirmThen({title:tr('إنشاء سياسة المراجعة فقط؟','Initialize shadow-only policy?'),confirmLabel:tr('تهيئة','Initialize'),tone:'default'},()=>{void act(async s=>{await api.policy(projectId,0,s);refresh()})})}}>{tr('تهيئة سياسة المراجعة','Initialize shadow policy')}</button>}
  {error&&<p role="alert" className="tc-danger">{error==='conflict'?tr('تغيرت البيانات أو الصلاحية. حدّث القائمة قبل إعادة المحاولة.','State changed or authorization denied. Refresh before retrying.'):tr('تعذر إكمال الطلب. لم يتم تأكيد التغيير.','Request could not be completed. No change confirmed.')}</p>}
  {notice&&<output className="block">{notice==='created'?tr('تم إنشاء الصلاحية.','Grant created.'):notice==='updated'?tr('تم تعديل الصلاحية.','Grant revised.'):tr('تم إلغاء الصلاحية.','Grant revoked.')}</output>}
  <label className="tc-auth-field">{tr('الهدف','Objective scope')}<select value={objective} disabled={busy} onChange={e=>{setObjective(e.target.value);setForm(fresh())}}><option value="">{tr('اختر هدفًا','Select objective')}</option>{objectives.map(id=><option key={id} value={id}>{id}</option>)}</select></label>
  {objectiveCursor&&<button className="tc-secondary self-start" disabled={busy} onClick={()=>void act(async s=>{const v=await teamCoordinatorReadApi.listObjectives(projectId,{after:objectiveCursor,signal:s});setObjectives(a=>[...new Set([...a,...v.objectives.map(x=>x.id)])]);setObjectiveCursor(v.nextCursor)})}>{tr('أهداف أخرى','More objectives')}</button>}
  {objectives.length===0&&<p className="text-sm">{tr('لا توجد أهداف مسجلة. لا يمكن إنشاء صلاحية دون هدف.','No objective records. A grant requires an existing objective.')}</p>}
  {objective&&<>
   <h4>{form.revision?tr('تعديل الصلاحية','Revise grant'):tr('صلاحية جديدة','New grant')}</h4>
   <form className="tc-auth-form" onSubmit={submit}>
    <fieldset disabled={busy||ready?.grants!=='ready'}><legend>{tr('المشاركون المؤهلون','Eligible participants')}</legend>
     {participants.map(p=><label className="tc-auth-check" key={p.memberId}><input type="checkbox" checked={form.members.includes(p.memberId)} disabled={!p.eligible} onChange={()=>update('members',toggle(form.members,p.memberId))}/><span>{p.displayName} {!p.eligible&&p.reason&&'('+reason(p.reason)+')'}</span></label>)}
     {participants.length===0&&<p>{tr('لا يوجد مشاركون موثقون.','No verified participants.')}</p>}
     {participantCursor&&<button type="button" className="tc-secondary" onClick={()=>void act(async s=>{const v=await api.participants(projectId,participantCursor,s);setParticipants(a=>[...a,...v.items]);setParticipantCursor(v.nextCursor)})}>{tr('مشاركون آخرون','More participants')}</button>}
    </fieldset>
    <fieldset disabled={busy||ready?.grants!=='ready'}><legend>{tr('الإجراءات المسموح بها','Allowed actions')}</legend>
     {grantActions.map(a=><label className="tc-auth-check" key={a}><input type="checkbox" checked={form.actions.includes(a)} onChange={()=>update('actions',toggle(form.actions,a))}/><span>{a.replaceAll('_',' ')}</span></label>)}
    </fieldset>
    <div className="tc-auth-grid">
     <label className="tc-auth-field">{tr('الغرض','Purpose')}<input required pattern="[a-z0-9][a-z0-9_-]{0,63}" value={form.purpose} onChange={e=>update('purpose',e.target.value)} maxLength={64} dir="ltr"/></label>
     <label className="tc-auth-field">{tr('الحد الأقصى','Maximum actions')}<input required type="number" min={1} max={100} value={form.max} onChange={e=>update('max',Number(e.target.value))}/></label>
     <label className="tc-auth-field">{tr('البداية','Start time')}<input required type="datetime-local" value={form.start} onChange={e=>update('start',e.target.value)}/></label>
     <label className="tc-auth-field">{tr('الانتهاء','Expiry time')}<input required type="datetime-local" value={form.end} onChange={e=>update('end',e.target.value)}/></label>
     <label className="tc-auth-field">{tr('وضع التنفيذ','Execution mode')}<input value="shadow" readOnly/></label>
    </div>
    <p className="text-sm">{tr('التعليمات الخارجية والتنفيذ الفعلي غير متاحين.','External instructions and live execution are unavailable.')}</p>
    <div className="tc-executive-toolbar"><button type="submit" className="tc-secondary" disabled={busy||!valid}>{form.revision?tr('حفظ التعديل','Save revision'):tr('إنشاء صلاحية','Create grant')}</button>{form.revision>0&&<button type="button" className="tc-secondary" disabled={busy} onClick={()=>setForm(fresh())}>{tr('إلغاء التعديل','Cancel edit')}</button>}</div>
   </form>
   <h4>{tr('سجل الصلاحيات','Grant catalog')}</h4>
   {!grants.length&&<p>{tr('لا توجد صلاحيات في الصفحة الحالية.','No grants in this page.')}</p>}
   {grants.map(g=><article key={g.grantId} className="tc-auth-record">
    <strong>{g.purpose}</strong><p>{tr('الإصدار','Revision')} {g.revision} · {g.mode} · {g.revokedAt!==null?tr('ملغاة','Revoked'):tr('محفوظة','Recorded')}</p>
    <p>{g.actions.join(', ')} · {g.maxActions} · {new Date(g.endsAt).toLocaleString()}</p>
    <div className="tc-executive-toolbar">
     <button type="button" className="tc-secondary" disabled={busy||g.revokedAt!==null||g.mode!=='shadow'||g.approvedInstructionIds.length!==0||ready?.grants!=='ready'} onClick={()=>setForm({id:g.grantId,revision:g.revision,members:g.memberIds,actions:g.actions,purpose:g.purpose,max:g.maxActions,start:localDate(g.startsAt),end:localDate(g.endsAt)})}>{tr('تعديل','Edit')}</button>
     <button type="button" className="tc-secondary" disabled={busy} onClick={()=>void act(async s=>{const v=await api.history(g,undefined,s);setGrantsState(prev=>({...prev,key:grantKey,history:{grant:g,...v}}))})}>{tr('الإصدارات','History')}</button>
     <button type="button" className="tc-secondary" disabled={busy} onClick={()=>void act(async s=>{const value=await api.inspect(g,s);setGrantsState(prev=>({...prev,key:grantKey,inspection:{grantId:g.grantId,value}}))})}>{tr('فحص الصلاحية','Inspect eligibility')}</button>
     <button type="button" className="tc-secondary" disabled={busy||g.revokedAt!==null} onClick={()=>{confirmThen({title:tr('إلغاء هذه الصلاحية؟','Revoke this grant?'),confirmLabel:tr('إلغاء الصلاحية','Revoke grant'),tone:'danger'},()=>{void act(async s=>{await api.revoke(g,s);setNotice('revoked');refresh()})})}}>{tr('إلغاء الصلاحية','Revoke grant')}</button>
    </div>
    {inspection?.grantId===g.grantId&&<output className="block">{tr('التنفيذ غير مسموح','Execution denied')}: {reason(inspection.value.reason)}</output>}
    {history?.grant.grantId===g.grantId&&<div><h5>{tr('سجل الإصدارات','Revision history')}</h5><ul>{history.items.map(h=><li key={h.revision}>{tr('الإصدار','Revision')} {h.revision} · {h.purpose} · {h.maxActions} {h.revokedAt!==null?tr('ملغاة','Revoked'):''}</li>)}</ul>{history.nextCursor!==null&&<button type="button" className="tc-secondary" disabled={busy} onClick={()=>{const next=history.nextCursor;if(next!==null)void act(async s=>{const v=await api.history(g,next,s);setGrantsState(prev=>prev.history?({...prev,key:grantKey,history:{...prev.history,items:[...prev.history.items,...v.items],nextCursor:v.nextCursor}}):prev)})}}>{tr('إصدارات أخرى','More revisions')}</button>}</div>}
   </article>)}
   {grantCursor&&<button type="button" className="tc-secondary self-start" disabled={busy} onClick={()=>void act(async s=>{const v=await api.grants(projectId,objective,grantCursor,s);setGrantsState(prev=>({...prev,key:grantKey,grants:[...prev.grants,...v.items],grantCursor:v.nextCursor}))})}>{tr('صلاحيات أخرى','More grants')}</button>}
  </>}
 </section>;
}
