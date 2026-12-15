import {useEffect,useRef,useState} from 'react';
import {useLocale} from '../../locale-context';
import {confirmDialog} from '../confirm';
import {ExecutiveRoomPanel} from './ExecutiveRoomPanel';
import {MemoryLibraryPanel,type MemoryLibraryRow} from './MemoryLibraryPanel';
import {PlaybookLibraryPanel,type PlaybookSummaryRow} from './PlaybookLibraryPanel';
type Room={roomId:string;status:'verified'|'suspended'|'revoked';bindingRevision:number;membershipEpoch:number};
type Kind='rooms'|'memories'|'playbooks';
type Page={items:unknown[];nextCursor:string|null;canReverify?:boolean};
const base='/api/team-coordinator/v1/libraries';
const record=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1;
const id=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const roomId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9]{5,20}(?:-[0-9]{1,20})?@g\.us$/.test(v);
const validRoom=(v:unknown):v is Room=>record(v)&&roomId(v.roomId)&&['verified','suspended','revoked'].includes(String(v.status))&&integer(v.bindingRevision)&&integer(v.membershipEpoch);
const validMemory=(v:unknown):v is MemoryLibraryRow=>record(v)&&id(v.memoryId)&&typeof v.kind==='string'&&typeof v.normalizedKey==='string'&&typeof v.content==='string'&&integer(v.revision)&&v.status==='active';
const validPlaybook=(v:unknown):v is PlaybookSummaryRow=>record(v)&&id(v.playbookId)&&typeof v.slug==='string'&&integer(v.activeRevision)&&v.lifecycle==='published'&&typeof v.stepCount==='number'&&Number.isSafeInteger(v.stepCount)&&v.stepCount>=0;
async function json(url:string,init:RequestInit):Promise<unknown>{
 const response=await fetch(url,{...init,credentials:'same-origin',cache:'no-store',redirect:'error'});
 if(!response.ok||!/^application\/json(?:;|\s*$)/i.test(response.headers.get('content-type')??''))throw Error('Request unavailable');
 return response.json();
}
export function ProjectLibraries({projectId}:{projectId:string}){
 const {tr}=useLocale();
 const [kind,setKind]=useState<Kind>('memories');
 return <section className="tc-section flex flex-col gap-3">
  <h3>{tr('المكتبات وغرف القيادة','Libraries & executive rooms')}</h3>
  <fieldset className="flex flex-wrap gap-2 border-0 p-0" aria-label={tr('اختر المكتبة','Choose library')}>
   {(['memories','playbooks','rooms'] as const).map(k=><button key={k} type="button" className="tc-secondary" aria-pressed={kind===k} onClick={()=>setKind(k)}>{k==='memories'?tr('الذاكرة','Memory'):k==='playbooks'?tr('الإجراءات','Playbooks'):tr('الغرف','Rooms')}</button>)}
  </fieldset>
  <LibraryPage key={kind+':'+projectId} kind={kind} projectId={projectId}/>
 </section>
}
function LibraryPage({kind,projectId}:{kind:Kind;projectId:string}){
 const {tr}=useLocale();
 const [cursor,setCursor]=useState<string|undefined>();
 const [revision,setRevision]=useState(0);
 const requestKey=`${projectId}:${kind}:${cursor??''}:${revision}`;
 const [result,setResult]=useState<{key:string;page:Page|null;error:boolean}|null>(null);
 const current=result?.key===requestKey?result:null;
 const page=current?.page??null;
 const [mutationError,setMutationError]=useState(false);
 const error=(current?.error??false)||mutationError;
 const [saving,setSaving]=useState(false);
 const [notice,setNotice]=useState(false);
 const mutation=useRef<AbortController|null>(null);
 useEffect(()=>()=>mutation.current?.abort(),[]);
 useEffect(()=>{
  const c=new AbortController();
  const q=new URLSearchParams(kind==='rooms'?{}:{projectId});if(cursor)q.set('after',cursor);
  const load=async()=>{
   try{
    const v=await json(base+'/'+kind+'?'+q,{signal:c.signal});
    if(c.signal.aborted)return;
    const validator=kind==='rooms'?validRoom:kind==='memories'?validMemory:validPlaybook;
    if(!record(v)||!Array.isArray(v.items)||v.items.length>20||!v.items.every(validator)||(kind==='rooms'&&typeof v.canReverify!=='boolean'))throw Error('Invalid page');
    const rawCursor=v.nextCursor;
    let nextCursor:string|null;
    if(rawCursor===null){nextCursor=null;}
    else if(kind==='rooms'&&roomId(rawCursor)){nextCursor=rawCursor;}
    else if(kind!=='rooms'&&id(rawCursor)){nextCursor=rawCursor;}
    else{throw Error('Invalid page');}
    setResult({key:requestKey,page:{items:v.items,nextCursor,canReverify:v.canReverify===true},error:false});
   }catch{
    if(!c.signal.aborted)setResult({key:requestKey,page:null,error:true});
   }
  };
  void load();
  return ()=>c.abort();
 },[projectId,kind,cursor,requestKey]);
 const refresh=()=>{setMutationError(false);setRevision(n=>n+1)};
 const act=async(key:string,action:'revoke'|'reverify',body:Record<string,unknown>)=>{
  if(mutation.current||!(await confirmDialog(action==='revoke'?{title:tr('هل تريد إلغاء هذا السجل؟','Revoke this record?'),confirmLabel:tr('إلغاء السجل','Revoke'),tone:'danger'}:{title:tr('تحقق من العضوية الحالية؟','Check current membership?'),confirmLabel:tr('تحقق','Check'),tone:'default'}))||mutation.current)return;
  const c=new AbortController();mutation.current=c;setSaving(true);setMutationError(false);setNotice(false);
  try{
   const value=await json(base+'/'+kind+'/'+encodeURIComponent(key)+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:c.signal});
   if(!record(value)||value.ok!==true||(kind==='rooms'?value.roomId!==key:value.id!==key))throw Error('Unconfirmed receipt');
   if(!c.signal.aborted){setNotice(true);refresh()}
  }catch{if(!c.signal.aborted)setMutationError(true)}finally{if(mutation.current===c){mutation.current=null;if(!c.signal.aborted)setSaving(false)}}
 };
 return <div className="flex flex-col gap-3" aria-busy={saving||(!page&&!error)}>
  <button type="button" className="tc-secondary self-start" disabled={saving||(!page&&!error)} onClick={refresh}>{tr('تحديث المكتبة','Refresh library')}</button>
  {notice&&<output className="block">{tr('تم حفظ التغيير.','Change recorded.')}</output>}
  {error&&<p role="alert" className="tc-danger">{tr('تعذر تحميل المكتبة أو تأكيد الإجراء.','Library unavailable or action could not be confirmed.')}</p>}
  {!page&&!error&&<output className="block">{tr('جارٍ التحميل…','Loading library…')}</output>}
  {page&&kind==='memories'&&<MemoryLibraryPanel memories={page.items.filter(validMemory)} busy={saving} onRevoke={(key,r)=>act(key,'revoke',{projectId,expectedRevision:r})}/>}
  {page&&kind==='playbooks'&&<PlaybookLibraryPanel playbooks={page.items.filter(validPlaybook)} busy={saving} onRevoke={(key,r)=>act(key,'revoke',{projectId,expectedRevision:r})}/>}
  {page&&kind==='rooms'&&(page.items.length===0?<p className="tc-state">{tr('لا توجد غرف مرتبطة.','No bound rooms.')}</p>:page.items.filter(validRoom).map(room=><ExecutiveRoomPanel key={room.roomId} {...room} busy={saving} canReverify={page.canReverify===true} onReverify={()=>act(room.roomId,'reverify',{bindingRevision:room.bindingRevision,membershipEpoch:room.membershipEpoch})} onRevoke={()=>act(room.roomId,'revoke',{bindingRevision:room.bindingRevision,membershipEpoch:room.membershipEpoch})}/>))}
  {page&&<div className="tc-pagination">{cursor&&<button type="button" className="tc-secondary" disabled={saving} onClick={()=>setCursor(undefined)}>{tr('الصفحة الأولى','First page')}</button>}{page.nextCursor&&<button type="button" className="tc-secondary" disabled={saving} onClick={()=>setCursor(page.nextCursor??undefined)}>{tr('الصفحة التالية','Next page')}</button>}</div>}
 </div>
}
