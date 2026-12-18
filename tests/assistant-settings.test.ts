import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { selectVoiceProfile } from '../src/ai/voice-synthesizer';
import type { ChatMessage, VoiceProfile } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

test('settings persist across database close and reopen and are brand scoped',()=>{
  const profile: VoiceProfile = {id:'persisted',name:'Egyptian',voice:'Kore',model:'gemini-3.8-flash-tts',style:'warm',enabled:true};
  const dir=mkdtempSync(join(tmpdir(),'assistant-settings-'));
  try {
    const first=new MemoryStore({dataDir:dir});
    const model=llmProviderFromGeminiStub({generateContent:async()=>({text:''})});
    try {
      const agent=new ModeratorAgent(model,first,{brandId:'alpha'});
      agent.updateSettings({persona:{name:'Alpha',language:'en',rules:['Confirm stock'],voiceProfiles:[profile]},policy:{minConfidence:0.87}});
    }finally{first.close();}
    const reopened=new MemoryStore({dataDir:dir});
    try{
      const alpha=new ModeratorAgent(model,reopened,{brandId:'alpha'});
      const beta=new ModeratorAgent(model,reopened,{brandId:'beta'});
      expect(alpha.getPersona()).toMatchObject({name:'Alpha',language:'en',rules:['Confirm stock'],voiceProfiles:[profile]});
      expect(alpha.getPolicy().minConfidence).toBe(0.87);
      expect(beta.getPersona().name).not.toBe('Alpha');
      expect(beta.getPersona().voiceProfiles ?? []).toHaveLength(0);
    }finally{reopened.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('configured confidence, response language and delay reach the runtime',async()=>{
  const memory=new MemoryStore({dataDir:':memory:'});
  let prompt='';
  try {
    const agent=new ModeratorAgent(llmProviderFromGeminiStub({generateContent:async(_contents,options)=>{
      prompt=options?.systemInstruction??'';
      return {text:JSON.stringify({action:'reply',intent:'greeting',replyText:'Hello',reasoning:'Greeting',confidence:0.85})};
    }}),memory);
    agent.updatePersona({language:'en-GB',minConfidence:0.95,minTypingDelayMs:123,maxTypingDelayMs:123});
    const message:ChatMessage={id:'m',chatId:'settings-test@s.whatsapp.net',sender:'settings-test',text:'Hello there',timestamp:Date.now(),isFromMe:false,type:'text'};
    const result=await agent.processInboundMessage(message,{dryRun:true});
    expect(prompt).toContain('en-GB');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.action).toBe('human');
  }finally{memory.close();}
});

test('voice profiles are validated and persist in the scoped persona', () => {
  const memory = new MemoryStore({dataDir:':memory:'});
  try {
    const agent = new ModeratorAgent(llmProviderFromGeminiStub({generateContent:async()=>({text:''})}),memory);
    const profile = {id:'friendly',name:'Friendly Egyptian',voice:'Kore',model:'gemini-3.8-flash-tts',style:'warm, relaxed',enabled:true};
    agent.updateSettings({persona:{voiceProfiles:[profile]}});
    expect(agent.getPersona()).toMatchObject({voiceProfiles:[profile]});
    expect(()=>agent.updateSettings({persona:{voiceProfiles:[profile,profile]}})).toThrow();
    expect(()=>agent.updateSettings({persona:{voiceProfiles:[{...profile,model:'unsupported'}]}})).toThrow();
    expect(()=>agent.updateSettings({persona:{voiceProfiles:[{...profile,enabled:false}]}})).toThrow();
  } finally {memory.close();}
});

test('voice rotation is stable by contact, ignores disabled voices and retains the legacy default', () => {
  const memory = new MemoryStore({dataDir:':memory:'});
  try {
    const agent = new ModeratorAgent(llmProviderFromGeminiStub({generateContent:async()=>({text:''})}),memory);
    const base = agent.getPersona();
    const a: VoiceProfile = {id:'a',name:'A',voice:'Kore',model:'gemini-3.8-flash-tts',style:'warm',enabled:true};
    const b: VoiceProfile = {...a,id:'b',name:'B',voice:'Puck'};
    const disabled: VoiceProfile = {...a,id:'c',name:'C',enabled:false};
    const persona = {...base,voiceProfiles:[a,b,disabled]};
    const results = Array.from({length:100},(_,i)=>selectVoiceProfile(persona,'contact-'+i));
    expect(results).toContain(a);
    expect(results).toContain(b);
    expect(results).not.toContain(disabled);
    expect(selectVoiceProfile(persona,'contact-1') === selectVoiceProfile({...persona,voiceProfiles:[b,a,disabled]},'contact-1')).toBe(true);
    expect(selectVoiceProfile({...base,voiceProfiles:[]},'contact-1') === base.voiceName).toBe(true);
  } finally {memory.close();}
});
