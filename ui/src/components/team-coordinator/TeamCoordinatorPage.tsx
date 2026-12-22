import { useEffect, useRef, useState } from 'react';
import { Activity, ClipboardCheck, ClipboardList, FileBarChart, Settings, Users } from 'lucide-react';
import { useLocale } from '../../locale-context';
import { ApiError } from '../../api/client';
import { teamCoordinatorReadApi, type TeamCoordinatorBrowserContext, type TeamCoordinatorDigest, type TeamCoordinatorTaskList, type TeamCoordinatorTaskCursor, type TeamCoordinatorTaskDetail, type TeamCoordinatorTimeline } from '../../api/team-coordinator';
import { CoordinatorDraftComposer } from './CoordinatorDraftComposer';
import { CeoCommandPanel } from './CeoCommandPanel';
import { CoordinatorOverview } from './CoordinatorOverview';
import { CoordinatorHostPanel } from './CoordinatorHostPanel';
import { CoordinatorProjectPicker } from './CoordinatorProjectPicker';
import { EnrollmentRequests } from './EnrollmentRequests';
import { ProjectGrantAvailability } from './ProjectGrantAvailability';
import { ProjectLibraries } from './ProjectLibraries';
import { ProjectAuthorityPanel } from './ProjectAuthorityPanel';
import { DigestView } from './DigestView';
import { TaskDetail } from './TaskDetail';
import { TaskTable, type TaskFilter } from './TaskTable';
import { FollowUpTaskLink } from './FollowUpTaskLink';
import { TeamProposalsPanel } from './TeamProposalsPanel';
import { TeamRuntimeControlsPanel } from './TeamRuntimeControlsPanel';
import tcStyles from './team-coordinator.module.css';

export type CoordinatorSection = 'overview' | 'tasks' | 'team' | 'decisions' | 'reports' | 'settings';
export interface TeamCoordinatorPageProps { projectId?: string; workspaceId?: string; onClose?: () => void }
const SECTIONS = [
  { id: 'overview', ar: 'نظرة عامة', en: 'Overview', icon: Activity, descAr: 'حالة المتابعة والمشروعات', descEn: 'Monitor follow-ups and project status.' },
  { id: 'tasks', ar: 'المهام', en: 'Tasks', icon: ClipboardList, descAr: 'تابع المهام والمتابعات النشطة', descEn: 'Review active follow-ups and project tasks.' },
  { id: 'team', ar: 'الفريق', en: 'Team', icon: Users, descAr: 'إدارة دليل الفريق', descEn: 'Manage your executive team roster.' },
  { id: 'decisions', ar: 'القرارات', en: 'Decisions', icon: ClipboardCheck, descAr: 'راجع التعارضات والقرارات', descEn: 'Review conflicts and pending decisions.' },
  { id: 'reports', ar: 'التقارير', en: 'Reports', icon: FileBarChart, descAr: 'راجع المتابعات المكتملة والأدلة', descEn: 'Review completed follow-ups and evidence.' },
  { id: 'settings', ar: 'الإعدادات', en: 'Settings', icon: Settings, descAr: 'إدارة الصلاحيات وجدولة المتابعة', descEn: 'Configure executive access and follow-up scheduling.' },
] as const;

export function TeamCoordinatorPage({ projectId, workspaceId, onClose }: TeamCoordinatorPageProps) {
  const { language, direction, tr } = useLocale();
  const [section, setSection] = useState<CoordinatorSection>('overview');
  const [revision, setRevision] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const scopeKey = `${revision}:${projectId ?? ''}:${workspaceId ?? ''}`;
  const [scopeState, setScopeState] = useState<{
    key: string;
    scope: TeamCoordinatorBrowserContext | null;
    project: string | null;
    phase: 'loading' | 'ready' | 'unavailable' | 'denied';
  }>({ key: '', scope: null, project: null, phase: 'loading' });
  const currentScope = scopeState.key === scopeKey ? scopeState : null;
  const scope = currentScope?.scope ?? null;
  const project = currentScope?.project ?? null;
  const phase = currentScope?.phase ?? 'loading';
  const setProject = (nextProject: string | null) =>
    setScopeState(prev => ({ ...prev, key: scopeKey, project: nextProject }));
  useEffect(() => {
    const controller = new AbortController();
    const run = async () => {
      try {
        const value = await teamCoordinatorReadApi.getContext({ signal: controller.signal });
        if (!controller.signal.aborted) {
          // Project selection must be explicitly confirmed by the authorized catalog.
          setScopeState({ key: scopeKey, scope: value, project: null, phase: 'ready' });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const nextPhase = error instanceof ApiError && (error.status === 401 || error.status === 403) ? 'denied' : 'unavailable';
          setScopeState({ key: scopeKey, scope: null, project: null, phase: nextPhase });
        }
      }
    };
    void run();
    return () => controller.abort();
  }, [scopeKey]);
  const current = SECTIONS.find(item => item.id === section) ?? SECTIONS[0];
  return (
    <main lang={language} dir={direction} className="tc-page" data-styled={Boolean(tcStyles) || undefined}>
      <header className="tc-header">
        <div><h1>{tr('مساعد الفريق', 'Team Coordinator')}</h1><p>{tr('متابعة المهام والأدلة والموافقات بصلاحيات محددة', 'Permission-bound task coordination, evidence, and approvals')}</p></div>
        {onClose && <button type="button" onClick={onClose} className="tc-secondary">{tr('العودة للدردشات', 'Back to chats')}</button>}
      </header>
      <nav aria-label={tr('أقسام مساعد الفريق', 'Team Coordinator sections')} className="tc-nav">
        {SECTIONS.map(item => <button key={item.id} type="button" aria-current={section === item.id ? 'page' : undefined} onClick={() => setSection(item.id)}><item.icon size={17} aria-hidden="true"/>{tr(item.ar,item.en)}</button>)}
      </nav>
      <div className="tc-content">
        <div className="tc-section-heading"><h2>{tr(current.ar,current.en)}</h2><p>{tr(current.descAr,current.descEn)}</p></div>
        <CeoCommandPanel section={section} />
        {section === 'decisions' && <TeamProposalsPanel />}
        {section === 'team' && <p className="tc-state">{tr('دليل الفريق خاص بمتابعات واتساب. تسجيل أعضاء المشروعات وصلاحياتهم يتطلب خدمة المشروعات المصرح بها.', 'This roster is for WhatsApp follow-ups. Project enrollment and authorization require the verified project service.')}</p>}
        <section className="tc-project-section" hidden={false}>
          <h3>{tr('تنسيق المشروعات', 'Project coordination')}</h3>
          <CoordinatorHostPanel contextReady={phase === 'ready'} refreshKey={revision} onProjectCreated={() => { setProject(null); setCatalogRevision(n => n + 1); }}/>
          {phase === 'loading' ? <output className="tc-state block">{tr('جارٍ التحقق من الوصول للمشروعات…','Checking project access…')}</output> : (phase === 'unavailable' || phase === 'denied') ? (
            <output className="tc-state block"><p>{phase === 'denied' ? tr('يلزم التحقق من دخول المالك.', 'Verified owner access required.') : tr('بيانات المشروعات غير متاحة الآن. لا يمكن عرض المهام أو الموافقات أو التقارير الخاصة بالمشروعات.', 'Project data is unavailable. Project tasks, approvals and reports cannot be displayed.')}</p><button type="button" onClick={() => setRevision(n => n+1)}>{tr('إعادة المحاولة','Retry access')}</button></output>
          ) : scope && <>
            <CoordinatorProjectPicker key={catalogRevision} selectedProjectId={project} onSelectionChange={setProject}/>
            {!project ? <p className="tc-state">{tr('اختر مشروعًا لعرض بياناته.', 'Choose a project to view its data.')}</p> : <ProjectContent key={project+':'+section} section={section} projectId={project} workspaceId={scope.workspaceId}/>}
          </>}
        </section>
      </div>
    </main>
  );
}

function ProjectContent({section,projectId,workspaceId}:{section:CoordinatorSection; projectId:string;workspaceId:string}) {
  const {tr}=useLocale();
  const [filter,setFilter]=useState<TaskFilter>('all');
  const [selected,setSelected]=useState<string|null>(null);
  const [detailRevision,setDetailRevision]=useState(0);
  const [timelinePage,setTimelinePage]=useState(1);
  const [timelineLoading,setTimelineLoading]=useState(false);
  const [timelineFailed,setTimelineFailed]=useState(false);
  const timelineRequest=useRef<AbortController|null>(null);
  useEffect(()=>()=>timelineRequest.current?.abort(),[]);
  const [cursor,setCursor]=useState<TeamCoordinatorTaskCursor|undefined>();
  const [pageNumber,setPageNumber]=useState(1);
  const [revision,setRevision]=useState(0);
  const listKey=`${section}:${projectId}:${workspaceId}:${revision}:${cursor?`${cursor.objectiveId}:${cursor.taskId}`:''}`;
  const [listState,setListState]=useState<{key:string;tasks:TeamCoordinatorTaskList|null;digest:TeamCoordinatorDigest|null;error:boolean}>({key:'',tasks:null,digest:null,error:false});
  const currentList=listState.key===listKey?listState:null;
  const tasks=currentList?.tasks??null;
  const digest=currentList?.digest??null;
  const error=currentList?.error??false;
  const detailKey=selected?`${projectId}:${selected}:${detailRevision}`:'';
  const [detailState,setDetailState]=useState<{key:string;detail:TeamCoordinatorTaskDetail|null;timeline:TeamCoordinatorTimeline|null;error:boolean}>({key:'',detail:null,timeline:null,error:false});
  const currentDetail=detailState.key===detailKey?detailState:null;
  const detail=currentDetail?.detail&&currentDetail.timeline?{detail:currentDetail.detail,timeline:currentDetail.timeline}:null;
  const detailError=currentDetail?.error??false;
  const loadTimeline=(after?:{revision:number})=>{
    if(!selected)return;
    timelineRequest.current?.abort();
    const controller=new AbortController();timelineRequest.current=controller;
    setTimelineLoading(true);setTimelineFailed(false);
    const run=async()=>{
      try{
        const timeline=await teamCoordinatorReadApi.getTimeline(projectId,selected,{after,signal:controller.signal});
        if(controller.signal.aborted)return;
        setDetailState(prev=>prev.key===detailKey&&prev.detail&&prev.detail.taskId===selected?{...prev,timeline}:prev);
        setTimelinePage(n=>after?n+1:1);
      }catch{
        if(!controller.signal.aborted)setTimelineFailed(true);
      }finally{
        if(!controller.signal.aborted)setTimelineLoading(false);
      }
    };
    void run();
  };
  useEffect(()=>{
    if(section!=='tasks'&&section!=='reports')return undefined;
    const c=new AbortController();
    const run=async()=>{
      try{
        if(section==='tasks'){
          const v=await teamCoordinatorReadApi.listTasks(projectId,{signal:c.signal,after:cursor});
          if(!c.signal.aborted)setListState({key:listKey,tasks:v,digest:null,error:false});
        }else if(section==='reports'){
          const v=await teamCoordinatorReadApi.digest(projectId,{signal:c.signal,after:cursor});
          if(!c.signal.aborted){
            if(v.workspaceId!==workspaceId)setListState({key:listKey,tasks:null,digest:null,error:true});
            else setListState({key:listKey,tasks:null,digest:v,error:false});
          }
        }
      }catch{
        if(!c.signal.aborted)setListState({key:listKey,tasks:null,digest:null,error:true});
      }
    };
    void run();
    return ()=>c.abort();
  },[section,projectId,workspaceId,cursor,listKey]);
  useEffect(()=>{
    if(!selected)return undefined;
    const c=new AbortController();
    const run=async()=>{
      try{
        const [taskDetail,timeline]=await Promise.all([
          teamCoordinatorReadApi.getTask(projectId,selected,{signal:c.signal}),
          teamCoordinatorReadApi.getTimeline(projectId,selected,{signal:c.signal}),
        ]);
        if(!c.signal.aborted)setDetailState({key:detailKey,detail:taskDetail,timeline,error:false});
      }catch{
        if(!c.signal.aborted)setDetailState({key:detailKey,detail:null,timeline:null,error:true});
      }
    };
    void run();
    return ()=>c.abort();
  },[projectId,selected,detailKey]);
  if(section==='overview')return <><CoordinatorOverview projectId={projectId} expectedWorkspaceId={workspaceId}/><CoordinatorDraftComposer projectId={projectId} workspaceId={workspaceId}/></>;
  if(section==='decisions')return <ProjectAuthorityPanel projectId={projectId} kind='approvals'/>;
  if(section==='team')return <><ProjectAuthorityPanel projectId={projectId} kind='members'/><EnrollmentRequests projectId={projectId}/><ProjectGrantAvailability key={projectId} projectId={projectId}/></>;
  if(section==='settings')return <><TeamRuntimeControlsPanel projectId={projectId}/><ProjectLibraries projectId={projectId}/><p className="tc-state">{tr('إدارة صلاحيات المشروع متاحة في تبويب الفريق.','Manage project grants in the Team tab.')}</p></>;
  if(error)return <div className="tc-state" role="alert">{tr('تعذر تحميل بيانات المشروع.','Could not load project data.')} <button type="button" onClick={()=>setRevision(n=>n+1)}>{tr('إعادة المحاولة','Retry')}</button></div>;
  const selectTask=(id:string)=>{timelineRequest.current?.abort();setSelected(id);setTimelinePage(1);setTimelineLoading(false);setTimelineFailed(false);setDetailRevision(n=>n+1)};
  const closeTask=()=>{timelineRequest.current?.abort();setSelected(null);setTimelinePage(1);setTimelineLoading(false);setTimelineFailed(false)};
  const movePage=(after?:TeamCoordinatorTaskCursor)=>{
    timelineRequest.current?.abort();setSelected(null);setTimelinePage(1);setTimelineLoading(false);setTimelineFailed(false);
    setPageNumber(previous=>after?previous+1:1);setCursor(after);setRevision(n=>n+1);
  };
  const pagination=(next:TeamCoordinatorTaskCursor|null,kind:'tasks'|'reports')=><div className="tc-pagination">
    <span>{tr('صفحة','Page')} {pageNumber}</span>
    {pageNumber>1&&<button className="tc-secondary" type="button" onClick={()=>movePage()}>{kind==='tasks'?tr('أول صفحة مهام','First task page'):tr('أول صفحة تقارير','First report page')}</button>}
    {next&&<button className="tc-secondary" type="button" onClick={()=>movePage(next)}>{kind==='tasks'?tr('صفحة المهام التالية','Next task page'):tr('صفحة التقارير التالية','Next report page')}</button>}
  </div>;
  if(section==='reports')return digest?<><DigestView digest={digest}/>{pagination(digest.nextCursor,'reports')}</>:<output className="tc-state block">{tr('جارٍ التحميل…','Loading report…')}</output>;
  return tasks?<><TaskTable tasks={tasks.tasks} filter={filter} onFilterChange={setFilter} onSelectTask={selectTask}/>{pagination(tasks.nextCursor,'tasks')}{selected&&!detail&&(detailError?<div className="tc-state" role="alert">{tr('تعذر تحميل التفاصيل.','Task details unavailable.')}<button type="button" onClick={()=>setDetailRevision(n=>n+1)}>{tr('إعادة المحاولة','Retry details')}</button><button type="button" onClick={closeTask}>{tr('إغلاق','Close')}</button></div>:<output className="tc-state block">{tr('جارٍ تحميل التفاصيل…','Loading task details…')}<button type="button" onClick={closeTask}>{tr('إغلاق','Close')}</button></output>)}{detail&&<TaskDetail detail={detail.detail} timeline={detail.timeline} onTimelinePage={loadTimeline} timelineLoading={timelineLoading} timelineFailed={timelineFailed} timelinePage={timelinePage} onClose={closeTask}/>}{detail&&<FollowUpTaskLink key={detail.detail.taskId} projectId={projectId} objectiveId={detail.detail.objectiveId} taskId={detail.detail.taskId}/>}</>:<output className="tc-state block">{tr('جارٍ التحميل…','Loading tasks…')}</output>;
}
