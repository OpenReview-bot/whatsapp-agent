import { useEffect, useRef, useState } from 'react';
import { Headphones, Plus, Trash2, Play } from 'lucide-react';
import { useLocale } from '../locale-context';
import { api } from '../api/client';
import type { VoiceProfile } from '../api/types';

const voices = ['Zephyr','Puck','Charon','Kore','Fenrir','Leda','Orus','Aoede','Callirrhoe','Autonoe','Enceladus','Iapetus','Umbriel','Algieba','Despina','Erinome','Algenib','Rasalgethi','Laomedeia','Achernar','Alnilam','Schedar','Gacrux','Pulcherrima','Achird','Zubenelgenubi','Vindemiatrix','Sadachbia','Sadaltager','Sulafat'];
const tags = ['short pause','long pause','breath','chuckle','sigh','laugh'];
type Props = {profiles: VoiceProfile[]; legacyVoice?: string; ttsProvider?: string; ttsStreaming?: boolean; ttsStoredVoices?: boolean; ttsDesignedVoices?: number; onChange: (profiles:VoiceProfile[])=>void; onLegacyChange:(voice:string)=>void; onDesignBusy:(busy:boolean)=>void};

export function VoiceNotesSettings({profiles,legacyVoice,ttsProvider,ttsStreaming,ttsStoredVoices,ttsDesignedVoices,onChange,onLegacyChange,onDesignBusy}:Props) {
  const { tr } = useLocale();
  const [selectedId,setSelectedId] = useState(profiles[0]?.id);
  const selected = profiles.find(profile=>profile.id===selectedId) ?? profiles[0];
  const presetVoice = voices.find(voice=>voice.toLowerCase()===selected?.voice.toLowerCase());
  const defaultPreset = voices.find(voice=>voice.toLowerCase()===legacyVoice?.toLowerCase());
  const [sample,setSample] = useState(()=>tr('أهلاً بحضرتك، <short pause> ممكن أساعدك في إيه؟','Hi there, <short pause> how can I help you today?'));
  const [audio,setAudio] = useState('');
  const [error,setError] = useState('');
  const [pending,setPending] = useState(false);
  const [description,setDescription] = useState('');
  const [aiBrief,setAiBrief] = useState('');
  const [aiNotice,setAiNotice] = useState('');
  const [aiError,setAiError] = useState('');
  const [aiPending,setAiPending] = useState(false);
  const [designPending,setDesignPending] = useState(false);
  const [designError,setDesignError] = useState('');
  const [designNotice,setDesignNotice] = useState('');
  const [consentAttested,setConsentAttested] = useState(false);
  const [lifecyclePending,setLifecyclePending] = useState(false);
  const [lifecycleError,setLifecycleError] = useState('');
  const [lifecycleNotice,setLifecycleNotice] = useState('');
  const mounted = useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const request = useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  useEffect(()=>()=>{if(audio)URL.revokeObjectURL(audio);},[audio]);
  const invalidate = () => {request.current?.abort();request.current=null;setPending(false);setAudio('');setError('');};
  const edit = (patch:Partial<VoiceProfile>) => {
    if(!selected)return;
    invalidate();
    onChange(profiles.map(profile=>{
      if(profile.id!==selected.id)return profile;
      const next={...profile,...patch};
      // Slice 9: a designed-voice record only ever describes its own id.
      if(next.designed && next.designed.providerVoiceId!==next.voice) delete next.designed;
      return next;
    }));
  };
  const add = () => {
    const profile:VoiceProfile={id:crypto.randomUUID(),name:tr('صوت جديد','New voice')+' '+(profiles.length+1),voice:voices.find(voice=>voice.toLowerCase()===legacyVoice?.toLowerCase())??'Kore',model:'gemini-3.8-flash-tts',style:'',enabled:true};
    invalidate();setSelectedId(profile.id);onChange([...profiles,profile]);
  };
  const preview = async () => {
    if(!selected || pending)return;
    const controller = new AbortController();request.current=controller;setPending(true);setError('');setAudio('');
    try {
      const blob=await api.previewVoice(selected,sample,controller.signal);
      if(!controller.signal.aborted)setAudio(URL.createObjectURL(blob));
    }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:tr('تعذر توليد الصوت','Could not generate audio'));}
    finally{if(request.current===controller){request.current=null;setPending(false);}}
  };
  const design = async (remix: boolean) => {
    if (!selected || designPending || !selected.name.trim() || !description.trim() || !consentAttested) return;
    invalidate();onDesignBusy(true);setDesignPending(true);setDesignError('');setDesignNotice('');
    try {
      const created = await api.designVoice(selected.name,description,remix?selected.voice:undefined,consentAttested);
      if (!mounted.current) return;
      onChange(profiles.map(profile=>profile.id===selected.id?{...profile,voice:created.voiceId,designed:created.designed}:profile));
      setConsentAttested(false);
      setDesignNotice(tr('تم إنشاء الصوت. جرّبه ثم احفظ الإعدادات لتفعيله.','Voice created. Preview it, then save settings to activate it.'));
      setDescription('');
    } catch (e) {
      if (mounted.current) setDesignError(e instanceof Error?e.message:tr('تعذر تأكيد إنشاء الصوت','Voice creation could not be confirmed'));
    } finally { onDesignBusy(false);if (mounted.current) setDesignPending(false); }
  };
  const designWithAI = async () => {
    if (designPending || aiPending || pending || profiles.length>=20 || !aiBrief.trim()) return;
    invalidate();onDesignBusy(true);setAiPending(true);setAiNotice('');setAiError('');
    try {
      const result=await api.designVoiceWithAI(aiBrief.trim());
      if (!mounted.current) return;
      const profile:VoiceProfile={id:crypto.randomUUID(),name:result.name,voice:result.voice,model:'gemini-3.8-flash-tts',style:result.style,enabled:true};
      onChange([...profiles,profile]);setSelectedId(profile.id);setAiBrief('');
      setAiNotice(tr('تم تصميم تعليمات الصوت واختيار الصوت الأساسي. جرّبه ثم احفظ الإعدادات.','Voice prompt and base voice generated. Preview, then save changes to activate.'));
    } catch (e) {
      if(mounted.current)setAiError(e instanceof Error?e.message:tr('تعذر إنشاء الصوت','Could not create voice'));
    } finally {onDesignBusy(false);if(mounted.current)setAiPending(false);}
  };
  // #258 slice 10: lifecycle actions hit the server immediately (they
  // change provider-side state), then adopt the refreshed persona.
  const lifecycle = async (action: 'revoke' | 'delete' | 'erase') => {
    if (!selected?.designed || lifecyclePending) return;
    invalidate(); onDesignBusy(true); setLifecyclePending(true); setLifecycleError(''); setLifecycleNotice('');
    try {
      const result = await api.designedVoiceLifecycle(selected.designed.providerVoiceId, action);
      if (!mounted.current) return;
      onChange(result.profiles);
      const state = typeof result.outcome.state === 'string' ? result.outcome.state : '';
      setLifecycleNotice(state === 'provider_delete_failed'
        ? tr('الصوت متوقف محليًا الآن، لكن حذف المزود لم يكتمل بعد — أعد المحاولة لاحقًا.','The voice is stopped locally now, but provider deletion is still pending — retry later.')
        : action === 'revoke'
          ? tr('تم سحب إقرار الموافقة؛ الصوت لن يتكلم بعد الآن.','Consent revoked; this voice will no longer speak.')
          : action === 'erase'
            ? tr('تم محو الصوت محليًا ولدى المزود.','The voice was erased locally and at the provider.')
            : tr('تم حذف الصوت لدى المزود.','The voice was deleted at the provider.'));
    } catch (e) {
      if (mounted.current) setLifecycleError(e instanceof Error ? e.message : tr('تعذر تنفيذ إجراء دورة الحياة','Lifecycle action failed'));
    } finally { onDesignBusy(false); if (mounted.current) setLifecyclePending(false); }
  };
  const designedId = selected ? /^voice_[A-Za-z0-9_-]{1,154}$/.test(selected.voice) : false;
  const designedRecordMissing = Boolean(selected && designedId && selected.designed?.providerVoiceId!==selected.voice);
  const valid = Boolean(selected?.name.trim() && /^[A-Za-z][A-Za-z0-9_-]*$/.test(selected.voice) && !designedRecordMissing && !selected?.designed?.lifecycle);
  return <section className="wa-ps-card wa-voice-studio">
    <div className="wa-ps-card-head"><div><h2>{tr('الرسائل الصوتية','Voice notes')}</h2><p>{tr('أنشئ أصواتًا باسمها وأسلوبها، واستمع إليها قبل الحفظ.','Create named voice profiles and listen before saving.')}</p></div><Headphones size={20}/></div>
    <div className="wa-ps-section-body">
    <details className="wa-ai-voice-disclosure">
      <summary>{tr('صمّم بصمة صوتية بالذكاء الاصطناعي','Let AI design the voiceprint')}</summary>
      <div className="wa-ai-voice-design">
      <label className="wa-ps-field"><span>{tr('صف الصوت الذي تريده','Describe your ideal voice')}</span>
        <textarea rows={3} dir="auto" maxLength={1000} value={aiBrief} disabled={aiPending||designPending||profiles.length>=20} onChange={event=>setAiBrief(event.target.value)} placeholder={tr('مثلاً: شاب مصري، لهجة قاهرية، نبرة هادئة وواثقة، صوت دافئ وطبيعي','e.g. A young Egyptian Arabic speaker, natural Cairene accent, warm and calm, confident without sounding scripted')}/>
      </label>
      <p className="wa-ps-context-note">{tr('يختار Gemini صوتًا جاهزًا ويكتب تعليمات الإلقاء واللهجة والنبرة. لا ينشئ صوتًا مخصصًا في Google Cloud.','Gemini chooses an existing voice and writes its reusable delivery prompt. No custom cloud voice is created.')}</p>
      <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={!aiBrief.trim()||aiPending||designPending||pending||profiles.length>=20} onClick={()=>void designWithAI()}>{aiPending?tr('جارٍ تصميم البصمة…','Designing voiceprint…'):tr('صمّم البصمة الصوتية','Design voice prompt')}</button>
      {aiNotice&&<output className="wa-ps-context-note">{aiNotice}</output>}
      {aiError&&<p className="wa-ps-error" role="alert">{aiError}</p>}
      </div>
    </details>
    <div className="wa-voice-toolbar"><strong>{tr('الأصوات','Voice profiles')} ({profiles.length})</strong><button type="button" className="wa-ps-button wa-ps-button-outline" disabled={profiles.length>=20||designPending||aiPending} onClick={add}><Plus size={16}/>{tr('إضافة صوت','Add voice')}</button></div>
    {ttsProvider==='openai-compatible-tts'&&<p className="wa-voice-empty">{tr('مزود الصوت الحالي OpenAI-compatible: أسماء الأصوات خارج كتالوج الخادم المُعدّ تستخدم الصوت الافتراضي المُعدّ، ونموذج توليد الصوت أدناه خاص بـ Google TTS، والأصوات المصممة المخزّنة تُرفض صراحةً ولا تُستبدل بصوت آخر.','The active speech provider is OpenAI-compatible: voice names outside the server-configured catalog fall back to the configured default voice, the speech model below applies to Google TTS only, and stored designed voices are refused explicitly, never substituted with another voice.')}</p>}
    {ttsStoredVoices!==undefined&&<p className="wa-voice-empty">{ttsStoredVoices?tr('الأصوات المصممة المخزّنة مدعومة على مزود الصوت الحالي مع إقرار الموافقة','Stored designed voices are supported by the active speech provider, with a consent attestation')+` (${ttsDesignedVoices??0})`:tr('مزود الصوت الحالي لا يدعم الأصوات المصممة المخزّنة؛ تُرفض صراحةً بدل استبدالها','The active speech provider does not support stored designed voices; they are refused explicitly instead of substituted')}</p>}
    {ttsStreaming!==undefined&&<p className="wa-voice-empty">{ttsStreaming?tr('توليد الصوت بالبث مفعّل: يبدأ تحويل الصوت أثناء وصوله لتقليل زمن الانتظار، ولا يُرسل أي صوت جزئي.','Streaming synthesis is on: audio transcodes as it arrives for lower latency, and partial audio is never sent.'):tr('توليد الصوت بالبث غير مفعّل (TTS_STREAMING): يتم تنزيل الصوت كاملًا قبل التحويل.','Streaming synthesis is off (TTS_STREAMING): audio downloads fully before transcoding.')}</p>}
    {profiles.length===0 ? <div className="wa-voice-empty">
      <p>{tr('يستخدم المساعد الصوت الافتراضي حتى تضيف ملفًا صوتيًا.','The assistant uses the default voice until you add a profile.')}</p>
      <label className="wa-ps-field"><span>{tr('الصوت الافتراضي','Default voice')}</span><select disabled={aiPending} dir="ltr" value={defaultPreset?.toLowerCase()||legacyVoice||'kore'} onChange={event=>onLegacyChange(event.target.value)}>
        {voices.map(voice=><option key={voice} value={voice.toLowerCase()}>{voice}</option>)}
        <option value="ar-XA-Chirp3-HD-Fenrir">Chirp 3 HD Fenrir</option>
        {legacyVoice&&!defaultPreset&&legacyVoice!=='ar-XA-Chirp3-HD-Fenrir'&&<option value={legacyVoice}>{legacyVoice}</option>}
      </select></label>
    </div> : <>
      <div className="wa-voice-list" aria-label={tr('الأصوات','Voice profiles')}>
        {profiles.map(profile=><button type="button" key={profile.id} aria-pressed={selected?.id===profile.id} disabled={designPending||aiPending} onClick={()=>{invalidate();setDescription('');setDesignError('');setDesignNotice('');setConsentAttested(false);setSelectedId(profile.id);}}><span className="wa-voice-name">{profile.name||tr('بدون اسم','Untitled')}</span><small>{profile.enabled?tr('مفعّل','Active'):tr('غير مفعّل','Inactive')}</small></button>)}
      </div>
      {selected&&<fieldset className="wa-voice-editor" aria-label={tr('تعديل الصوت','Edit voice')} disabled={designPending||aiPending}>
        <div className="wa-voice-toolbar"><h3>{tr('تعديل الصوت','Edit voice')}</h3><button type="button" className="wa-ps-button wa-ps-button-quiet" onClick={()=>{invalidate();onChange(profiles.filter(profile=>profile.id!==selected.id));}}><Trash2 size={15}/>{tr('حذف','Remove')}</button></div>
        <div className="wa-ps-field-grid">
          <label className="wa-ps-field"><span>{tr('اسم الصوت','Profile name')}</span><input dir="auto" maxLength={120} value={selected.name} onChange={event=>edit({name:event.target.value})}/></label>
          <label className="wa-ps-field"><span>{tr('نموذج توليد الصوت','Speech model')}</span><select value={selected.model} onChange={event=>edit({model:event.target.value==='gemini-3.8-flash-lite-tts'?'gemini-3.8-flash-lite-tts':'gemini-3.8-flash-tts'})}><option value="gemini-3.8-flash-tts">Gemini 3.8 Flash TTS</option><option value="gemini-3.8-flash-lite-tts">Gemini 3.8 Flash-Lite TTS</option></select></label>
        </div>
        <label className="wa-ps-field"><span>{tr('مصدر الصوت','Voice source')}</span><select dir="ltr" value={presetVoice??'custom'} onChange={event=>edit({voice:event.target.value==='custom'?'':event.target.value})}>
          <optgroup label={tr('الأصوات الجاهزة','Preset voices')}>{voices.map(voice=><option key={voice} value={voice}>{voice}</option>)}</optgroup>
          <option value="custom">{tr('معرّف صوت مخصص','Custom voice ID')}</option>
        </select></label>
        {!presetVoice&&<label className="wa-ps-field"><span>{tr('معرّف صوت مخصص','Custom voice ID')}</span><input aria-label={tr('معرّف صوت مخصص','Custom voice ID')} dir="ltr" maxLength={160} value={selected.voice} onChange={event=>edit({voice:event.target.value})} placeholder="voice_…"/><small>{tr('أدخل معرّف الصوت من Google Cloud أو أنشئ صوتًا أدناه.','Enter a Google Cloud voice ID or create a voice below.')}</small></label>}
        {selected.designed&&selected.designed.providerVoiceId===selected.voice&&<p className="wa-ps-context-note">{tr('صوت مصمم مخزّن','Stored designed voice')} · Google · {new Date(selected.designed.createdAt).toLocaleDateString()} · {tr('إقرار الموافقة مسجّل','consent attestation recorded')}</p>}
        {selected.designed&&selected.designed.providerVoiceId===selected.voice&&<div className="wa-voice-design-actions">
          <p className="wa-ps-context-note">{tr('الحالة','State')}: {selected.designed.lifecycle ? selected.designed.lifecycle.state : 'active'} · {tr('مرات الاستخدام','Syntheses')}: {selected.designed.usage?.synthesisCount ?? 0}{selected.designed.usage?.lastUsedAt ? ` · ${tr('آخر استخدام','Last used')}: ${new Date(selected.designed.usage.lastUsedAt).toLocaleString()}` : ''}{selected.designed.lifecycle?.providerDeleteStatus ? ` · ${tr('حذف المزود','Provider deletion')}: ${selected.designed.lifecycle.providerDeleteStatus}` : ''}{selected.designed.lifecycle?.erasurePending ? ` · ${tr('المحو لدى المزود معلّق','Provider erasure pending')}` : ''}</p>
          <p className="wa-ps-context-note">{tr('إعادة التسمية تتم محليًا في ملف الصوت؛ اسم المزود لا يقبل التعديل. سحب الموافقة يوقف الصوت فورًا دون حذف المزود.','Rename applies to the workspace profile; the provider display name cannot be updated. Revoking consent stops the voice immediately without deleting it at the provider.')}</p>
          <div className="wa-voice-design-actions">
            {!selected.designed.lifecycle&&<button type="button" className="wa-ps-button wa-ps-button-outline" disabled={lifecyclePending} onClick={()=>void lifecycle('revoke')}>{tr('سحب إقرار الموافقة','Revoke consent')}</button>}
            {selected.designed.lifecycle?.state!=='deleted'&&<button type="button" className="wa-ps-button wa-ps-button-outline" disabled={lifecyclePending} onClick={()=>void lifecycle('delete')}>{selected.designed.lifecycle?.state==='provider_delete_failed' ? tr('إعادة محاولة الحذف','Retry deletion') : tr('حذف الصوت لدى المزود','Delete voice at provider')}</button>}
            {selected.designed.lifecycle?.state!=='deleted'&&<button type="button" className="wa-ps-button wa-ps-button-outline" disabled={lifecyclePending} onClick={()=>void lifecycle('erase')}>{tr('محو كامل','Erase completely')}</button>}
          </div>
          {lifecycleError&&<p role="alert" className="wa-ps-error">{lifecycleError}</p>}
          {lifecycleNotice&&<output className="wa-ps-context-note">{lifecycleNotice}</output>}
        </div>}
        {designedRecordMissing&&<div className="wa-voice-design-actions"><label className="wa-ps-switch-row" aria-label={tr('إقرار الموافقة على الصوت المصمم','Designed voice consent attestation')}><span><strong>{tr('إقرار الموافقة','Consent attestation')}</strong><small>{tr('أؤكد أن هذا الصوت مصمم اصطناعيًا من وصف مكتوب ولا يقلّد شخصًا حقيقيًا دون إذنه. بدون الإقرار يُرفض الصوت ولا يُحفظ.','I attest this voice is a synthetic design from a written profile and does not clone a real person without their consent. Without the attestation the voice is refused and cannot be saved.')}</small></span><input type="checkbox" checked={consentAttested} onChange={event=>setConsentAttested(event.target.checked)}/></label><button type="button" className="wa-ps-button wa-ps-button-outline" disabled={!consentAttested} onClick={()=>{const stamp=new Date().toISOString();edit({designed:{provider:'google',providerVoiceId:selected.voice,createdBy:'owner',createdAt:stamp,consent:{attested:true,statement:'synthetic-voice-design-v1',attestedAt:stamp}}});setConsentAttested(false);}}>{tr('تسجيل الإقرار لهذا الصوت','Record attestation for this voice')}</button></div>}
        <details className="wa-voice-design">
          <summary>{tr('اختياري: إنشاء صوت سحابي مخصص','Optional: create or remix a custom cloud voice')} <small>Preview</small></summary>
          <label className="wa-ps-field"><span>{tr('وصف الشخصية الصوتية','Voice character description')}</span><textarea rows={3} maxLength={1000} dir="auto" value={description} onChange={event=>setDescription(event.target.value)} placeholder={tr('صوت مصري شاب، نبرة دافئة، خامة متوسطة، لهجة قاهرية طبيعية','A young Egyptian Arabic speaker with warm timbre and a natural Cairene accent')}/></label>
          <p className="wa-ps-context-note">{tr('يُحفظ الصوت في مشروع Google Cloud. قد تُحتسب تكلفة الإنشاء حتى لو لم تحفظ إعدادات التطبيق.','The voice is stored in your Google Cloud project. Charges may apply even if you discard app settings.')}</p>
          <label className="wa-ps-switch-row" aria-label={tr('إقرار الموافقة على إنشاء الصوت المصمم','Designed voice creation consent attestation')}><span><strong>{tr('إقرار الموافقة','Consent attestation')}</strong><small>{tr('أؤكد أن هذا الصوت مصمم اصطناعيًا من الوصف أعلاه ولا يقلّد شخصًا حقيقيًا دون إذنه.','I attest this voice is a synthetic design from the description above and does not clone a real person without their consent.')}</small></span><input type="checkbox" checked={consentAttested} onChange={event=>setConsentAttested(event.target.checked)}/></label>
          <div className="wa-voice-design-actions">
            <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={!selected.name.trim()||!description.trim()||!consentAttested||pending} onClick={()=>void design(false)}>{designPending?tr('جارٍ الإنشاء','Creating voice'):tr('تصميم صوت جديد','Design new voice')}</button>
            <button type="button" className="wa-ps-button wa-ps-button-outline" disabled={!valid||!description.trim()||!consentAttested||pending} onClick={()=>void design(true)}>{tr('تعديل الصوت الحالي','Remix current voice')}</button>
          </div>
          {designError&&<p role="alert" className="wa-ps-error">{designError}</p>}
          {designNotice&&<output className="wa-ps-context-note">{designNotice}</output>}
        </details>
        <label className="wa-ps-field"><span>{tr('تعليمات الصوت','Voice prompt')}</span><textarea rows={3} dir="auto" maxLength={240} value={selected.style} onChange={event=>edit({style:event.target.value})} placeholder="warm, conversational, measured pace"/><small>{tr('تُستخدم هذه التعليمات مع كل رسالة صوتية. يمكنك تعديلها وتجربتها قبل الحفظ.','Applied to every voice note. Edit and preview the prompt before saving.')}</small></label>
        <label className="wa-ps-switch-row" aria-label={tr('إتاحة الصوت للعملاء','Include in voice rotation')}><span><strong>{tr('إتاحة الصوت للعملاء','Include in voice rotation')}</strong><small>{tr('يُستخدم فقط بعد حفظ الإعدادات.','Used after you save changes.')}</small></span><input type="checkbox" role="switch" aria-checked={selected.enabled} checked={selected.enabled} onChange={event=>edit({enabled:event.target.checked})}/></label>
        {!profiles.some(profile=>profile.enabled)&&<p role="alert" className="wa-ps-error">{tr('فعّل صوتًا واحدًا على الأقل أو احذف الملفات الصوتية.','Enable at least one voice or remove the profiles.')}</p>}
        <div className="wa-voice-preview">
          <h3>{tr('تجربة الصوت','Listen to your voice')}</h3>
          <label className="wa-ps-field"><span>{tr('نص التجربة','Sample transcript')}</span><textarea rows={3} maxLength={500} dir="auto" value={sample} onChange={event=>{invalidate();setSample(event.target.value);}}/></label>
          <div className="wa-voice-tags">{tags.map(tag=><button type="button" key={tag} disabled={sample.length+tag.length+3>500} onClick={()=>{invalidate();setSample(current=>current+' <'+tag+'>');}}>{tag}</button>)}</div>
          <button type="button" className="wa-ps-button wa-ps-button-primary" disabled={!valid||!sample.trim()||pending} onClick={()=>void preview()}><Play size={15}/>{pending?tr('جارٍ توليد الصوت','Generating audio'):tr('توليد تجربة','Generate preview')}</button>
          <p className="wa-ps-context-note">{tr('التجربة تُرسل إلى Google Cloud ولا تُرسل لأي عميل.','Preview uses Google Cloud and does not send a WhatsApp message.')}</p>
          {error&&<p role="alert" className="wa-ps-error">{error}</p>}
          {audio&&<audio controls src={audio} aria-label={tr('تجربة الصوت','Voice preview')}><track kind="captions" label={tr('النص','Transcript')} srcLang={/\p{Script=Arabic}/u.test(sample)?'ar':'en'} src={'data:text/vtt;charset=utf-8,'+encodeURIComponent('WEBVTT\n\n00:00:00.000 --> 00:10:00.000\n'+sample.replace(/<[^>]*>/g,' ').replace(/&/g,'&amp;').replace(/\n+/g,' ')+'\n')}/></audio>}
        </div>
      </fieldset>}
    </>}
    </div>
  </section>;
}
