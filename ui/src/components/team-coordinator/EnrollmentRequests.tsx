import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useLocale} from '../../locale-context';
import {confirmDialog} from '../confirm';
import {teamAuthorizationApi,type Challenge} from '../../api/team-authorization';
type Item={enrollmentId:string;projectId:string;displayName:string;e164:string;role:string;zone:string;status:'pending_consent'|'enrolled'|'declined'|'revoked'};
type Page={items:Item[];nextCursor:string|null};
const base='/api/team-coordinator/v1/enrollment-requests';
const object=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v);
const isValidTimeZone = (timeZone: string) => {
  if (!timeZone.trim()) return false;
  try {
    return Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const item=(v:unknown,projectId:string):v is Item=>object(v)&&uuid(v.enrollmentId)&&v.projectId===projectId&&typeof v.displayName==='string'&&typeof v.e164==='string'&&typeof v.role==='string'&&typeof v.zone==='string'&&['pending_consent','enrolled','declined','revoked'].includes(String(v.status));
async function request(url:string,init:RequestInit):Promise<unknown>{
 const res=await fetch(url,{...init,credentials:'same-origin',cache:'no-store',redirect:'error'});
 if(!res.ok)throw Error(String(res.status));
 if(!/^application\/json(?:;|\s*$)/i.test(res.headers.get('content-type')??''))throw Error('Invalid response');
 return res.json();
}
export function EnrollmentRequests({projectId}:{projectId:string}){
 const {tr}=useLocale();
 const [cursor,setCursor]=useState<string|undefined>();
 const [revision,setRevision]=useState(0),[mutationError,setMutationError]=useState(''),[notice,setNotice]=useState('');
 const requestKey=`${projectId}:${cursor??''}:${revision}`;
 const [pageState,setPageState]=useState<{key:string;page:Page|null;loadError:boolean}>({key:'',page:null,loadError:false});
 const currentPage=pageState.key===requestKey?pageState:null;
 const page=currentPage?.page??null;
 const error=mutationError||(currentPage?.loadError?'load':'');
 const setError=(next:string)=>setMutationError(next);
 const [name,setName]=useState(''),[phone,setPhone]=useState(''),[role,setRole]=useState(''),[zone,setZone]=useState('UTC'),[busy,setBusy]=useState(false);
 const [challenge,setChallenge]=useState<{id:string;value:Challenge}|null>(null);
 const lock=useRef<AbortController|null>(null);
 useEffect(()=>()=>lock.current?.abort(),[]);
 useEffect(()=>{
  const c=new AbortController();
  const q=new URLSearchParams({projectId});if(cursor)q.set('after',cursor);
  const run=async()=>{
   try{
    const v=await request(base+'?'+q,{signal:c.signal});
    if(c.signal.aborted)return;
    if(!object(v)||!Array.isArray(v.items)||v.items.length>20||!v.items.every(x=>item(x,projectId))||(v.nextCursor!==null&&!uuid(v.nextCursor)))throw Error('Invalid page');
    setPageState({key:requestKey,page:{items:v.items,nextCursor:v.nextCursor},loadError:false});
   }catch{
    if(!c.signal.aborted)setPageState({key:requestKey,page:null,loadError:true});
   }
  };
  void run();
  return ()=>c.abort();
 },[projectId,cursor,requestKey]);
 const validZone=isValidTimeZone(zone);
 const valid=!!name.trim()&&/^\+[1-9]\d{7,14}$/.test(phone.trim())&&!!role.trim()&&validZone;
 const mutate=async(action:'create'|'cancel',id?:string)=>{
  if(lock.current||!page||(action==='create'&&!valid))return;
  if(action==='cancel'&&(!(await confirmDialog({title:tr('إلغاء طلب التسجيل؟','Cancel this enrollment request?'),confirmLabel:tr('إلغاء الطلب','Cancel request'),tone:'danger'}))||lock.current))return;
  const c=new AbortController();lock.current=c;setBusy(true);setError('');setNotice('');
  try{
   const v=await request(action==='create'?base:base+'/'+id+'/cancel',{method:'POST',headers:{'Content-Type':'application/json'},signal:c.signal,
    body:JSON.stringify(action==='create'?{projectId,displayName:name.trim(),phone:phone.trim(),role:role.trim(),zone:zone.trim()}:{projectId})});
   if(action==='create'?(!item(v,projectId)||v.status!=='pending_consent'):(!object(v)||v.ok!==true||v.id!==id))throw Error('Unconfirmed receipt');
   if(c.signal.aborted)return;
   if(action==='create'){setName('');setPhone('');setRole('');setCursor(undefined);}
   setNotice(action);setRevision(n=>n+1);
  }catch(e){if(!c.signal.aborted)setError(e instanceof Error&&e.message==='409'?'conflict':'mutation')}
  finally{if(lock.current===c){lock.current=null;if(!c.signal.aborted)setBusy(false)}}
 };
 const createChallenge=async(id:string)=>{
  if(lock.current)return;
  if(!(await confirmDialog({title:tr('إنشاء رمز موافقة جديد؟','Generate a new consent challenge?'),description:tr('الرمز الجديد يلغي أي رمز سابق.','This replaces any previous challenge.'),confirmLabel:tr('إنشاء الرمز','Generate'),tone:'default'}))||lock.current)return;
  const c=new AbortController();lock.current=c;setBusy(true);setError('');setChallenge(null);
  try{const value=await teamAuthorizationApi.challenge(projectId,id,c.signal);if(!c.signal.aborted)setChallenge({id,value});}
  catch(e){if(!c.signal.aborted)setError(e instanceof Error&&'status' in e&&e.status===409?'identity':'mutation')}
  finally{if(lock.current===c){lock.current=null;if(!c.signal.aborted)setBusy(false)}}
 };
 const submit=(event:FormEvent)=>{event.preventDefault();void mutate('create')};
 return <section className="tc-section flex flex-col gap-3">
  <h3>{tr('طلبات تسجيل أعضاء المشروع','Project enrollment requests')}</h3>
  <p className="text-sm text-[var(--text-muted)]">{tr('الطلب لا يمنح صلاحية الإرسال ولا يرسل دعوة. يجب التحقق من الموافقة بشكل مستقل.','A request does not grant sending permission or send an invitation. Consent must be verified separately.')}</p>
  {notice&&<output className="block">{notice==='create'?tr('تم حفظ طلب بانتظار الموافقة.','Pending consent request recorded.'):tr('تم إلغاء الطلب.','Enrollment request canceled.')}</output>}
  {error&&<p role="alert" className="tc-danger">{error==='load'?tr('خدمة التسجيل غير متاحة.','Enrollment service unavailable.'):error==='identity'?tr('اطلب من المشارك إرسال TC-ID إلى حساب واتساب المرتبط أولًا.','Ask the participant to send TC-ID to the bound WhatsApp account first.'):error==='conflict'?tr('الطلب موجود بالفعل أو لم يعد معلقًا.','Request already exists or is no longer pending.'):tr('تعذر تأكيد الإجراء.','Could not confirm the action.')}</p>}
  <button type="button" className="tc-secondary self-start" disabled={busy||(!page&&!error)} onClick={()=>setRevision(n=>n+1)}>{tr('تحديث الطلبات','Refresh requests')}</button>
  {page&&<>
   <form className="tc-form" onSubmit={submit}>
    <label className="flex flex-col gap-1 text-sm">{tr('اسم العضو','Enrollment name')}<input required maxLength={120} value={name} onChange={e=>setName(e.target.value)} disabled={busy} className="border rounded-md px-3"/></label>
    <label className="flex flex-col gap-1 text-sm">{tr('رقم دولي','Enrollment phone')}<input required type="tel" dir="ltr" maxLength={16} value={phone} onChange={e=>setPhone(e.target.value)} disabled={busy} className="border rounded-md px-3" placeholder="+12025550102"/></label>
    <label className="flex flex-col gap-1 text-sm">{tr('الدور','Enrollment role')}<input required maxLength={80} value={role} onChange={e=>setRole(e.target.value)} disabled={busy} className="border rounded-md px-3"/></label>
    <label className="flex flex-col gap-1 text-sm">{tr('المنطقة الزمنية','Enrollment timezone')}<input required maxLength={100} dir="ltr" value={zone} onChange={e=>setZone(e.target.value)} disabled={busy} className="border rounded-md px-3"/></label>
    <button type="submit" className="tc-secondary" disabled={!valid||busy}>{tr('إنشاء طلب تسجيل','Create enrollment request')}</button>
   </form>
   {page.items.length===0?<p className="tc-state">{tr('لا توجد طلبات.','No enrollment requests.')}</p>:<ul className="tc-roster-list">{page.items.map(x=><li key={x.enrollmentId} className="tc-roster-row"><span>{x.displayName}</span><bdi>{x.e164}</bdi><span>{x.status==='pending_consent'?tr('بانتظار الموافقة','Pending consent'):x.status==='revoked'?tr('ملغى','Canceled'):x.status==='enrolled'?tr('مسجل','Enrolled'):tr('مرفوض','Declined')}</span>{x.status==='pending_consent'&&<button className="tc-secondary" type="button" disabled={busy} onClick={()=>void mutate('cancel',x.enrollmentId)}>{tr('إلغاء الطلب','Cancel request')}</button>}{x.status==='pending_consent'&&<button className="tc-secondary" type="button" disabled={busy} onClick={()=>void createChallenge(x.enrollmentId)}>{tr('رمز الموافقة','Consent challenge')}</button>}{x.status==='enrolled'&&<p dir="ltr">TC-REVOKE {x.enrollmentId}</p>}</li>)}</ul>}
   {challenge&&page.items.some(x=>x.enrollmentId===challenge.id&&x.status==='pending_consent')&&<div className="tc-state tc-auth-record">
    <strong>{tr('موافقة المشارك','Participant consent')}</strong>
    <p>{tr('شارك التفاصيل يدويًا مع المشارك فقط. الموافقة تخص تنسيق هذا المشروع، ولا تسمح بالإرسال التلقائي.','Share these details privately with the participant only. Consent covers coordination for this project, not automated delivery.')}</p>
    <p>{challenge.value.projectName} · <bdi>{challenge.value.participantPhone}</bdi> → <bdi>{challenge.value.receivingPhone}</bdi></p>
    <p>{tr('ينتهي في','Expires at')} {new Date(challenge.value.expiresAt).toLocaleString()}</p>
    <label className="tc-auth-field">{tr('رسالة الموافقة','Consent command')}<textarea readOnly dir="ltr" value={'TC-CONSENT '+challenge.value.token+' GRANT'}/></label>
    <label className="tc-auth-field">{tr('رسالة الرفض','Decline command')}<textarea readOnly dir="ltr" value={'TC-CONSENT '+challenge.value.token+' DECLINE'}/></label>
    <p>{tr('يرسل المشارك أحد الأمرين من حسابه إلى الرقم المرتبط. لن يرسل التطبيق أي رسالة.','The participant sends one command from their account to the bound number. This app sends nothing.')}</p>
   </div>}
   <div className="tc-pagination">{cursor&&<button type="button" className="tc-secondary" disabled={busy} onClick={()=>setCursor(undefined)}>{tr('الصفحة الأولى','First request page')}</button>}{page.nextCursor&&<button type="button" className="tc-secondary" disabled={busy} onClick={()=>setCursor(page.nextCursor??undefined)}>{tr('الصفحة التالية','Next request page')}</button>}</div>
  </>}
 </section>
}
