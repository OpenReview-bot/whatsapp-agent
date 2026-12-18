import { expect, test } from 'bun:test';
import { planVoiceDesign } from '../src/ai/voice-design-planner';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

test('AI chooses a bounded voice identity and separate delivery direction', async () => {
  const result = await planVoiceDesign(llmProviderFromGeminiStub({generateContent: async (contents, options) => {
    expect(contents[0]?.parts[0]?.text).toContain('مصري');
    expect(options?.responseMimeType).toBe('application/json');
    expect(options?.systemInstruction).toContain('alternatives');
    return {text:JSON.stringify({candidates:[{name:'Bright voice',voice:'Zephyr',style:'Energetic'},{name:'Cairo advisor',voice:'Kore',style:'Conversational and reassuring'},{name:'Deep voice',voice:'Charon',style:'Slow'}],selectedIndex:1})};
  }}),'مصري صوته هادي');
  expect(result).toEqual({name:'Cairo advisor',voice:'Kore',style:'Conversational and reassuring'});
});

test('invalid AI plans never become voice creation instructions', async () => {
  const valid={name:'Voice',voice:'Kore',style:'Warm delivery'};
  for (const payload of [{candidates:[{...valid,name:''},valid,valid],selectedIndex:0},{candidates:[{...valid,voice:'invented-voice'},valid,valid],selectedIndex:0},{candidates:[{...valid,style:42},valid,valid],selectedIndex:0},{candidates:[valid,valid,valid],selectedIndex:3},{candidates:[valid],selectedIndex:0}]) {
    let rejected = false;
    try {
      await planVoiceDesign(llmProviderFromGeminiStub({generateContent:async()=>({text:JSON.stringify(payload)})}),'Warm');
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  }
});

test('production Vertex client never falls back to a developer API key when gcloud fails', async () => {
  const { GeminiClient } = await import('../src/ai/gemini-client');
  const client = new GeminiClient({provider:'vertex',apiKey:'fixture',project:'fixture'});
  // Stub the executable lookup rather than accessing the real account.
  const original=Bun.spawn;
  try {
    Reflect.set(Bun,'spawn',()=>{throw new Error('gcloud unavailable');});
    let message = '';
    try {
      await client.generateContent([{role:'user',parts:[{text:'fixture'}]}]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/Vertex AI authentication/);
  } finally { Reflect.set(Bun,'spawn',original); }
});
