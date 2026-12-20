import { rejects } from 'node:assert/strict';
import { describe, expect, it } from 'bun:test';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';

describe('VoiceSynthesizer', () => {
  it('rejects a non-string Chirp audio payload', async () => {
    const synth = new VoiceSynthesizer({
      vertexOnly: false,
      authProvider: async () => ({ token: 'local-test-token', project: 'local-test-project' }),
      fetcher: async (url) => url === 'https://texttospeech.googleapis.com/v1/text:synthesize'
        ? Response.json({ audioContent: [1, 2, 3] })
        : new Response(null, { status: 503 })
    });
    await rejects(synth.synthesizeVoice('Test'), /empty audioContent/);
  });

  it('uses the Gemini Developer API with the API key, never gcloud or the Chirp fallback', async () => {
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const synth = new VoiceSynthesizer({
      provider: 'api_key',
      apiKey: 'local-test-key',
      fetcher: async (url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
        requests.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) });
        return Response.json({ error: { message: 'local simulated unavailability' } }, { status: 503 });
      }
    });
    await rejects(synth.synthesizeVoice('أهلاً، الـ campaign ماشية تمام', {
      id: 'yahya', name: 'Yahya', voice: 'Charon', model: 'gemini-3.8-flash-tts', style: 'Confident and warm', enabled: true
    }), /Gemini TTS failed \(503\)/);
    // Slice 8: streaming is attempted first; its pre-audio 503 earns one
    // buffered same-model attempt, still on the API-key route only.
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:streamGenerateContent?alt=sse');
    expect(requests[1]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent');
    expect(requests[0]?.headers.get('x-goog-api-key')).toBe('local-test-key');
    expect(requests[0]?.headers.get('Authorization')).toBeNull();
    expect(requests[1]?.headers.get('x-goog-api-key')).toBe('local-test-key');
    expect(requests[1]?.body).toMatchObject({
      contents: [{ parts: [{ speechMetadata: { style: 'Confident and warm' } }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: 'Charon' } } }
    });
  });

  it('refuses the API-key route without a key', async () => {
    const synth = new VoiceSynthesizer({ provider: 'api_key', fetcher: async () => { throw new Error('no network expected'); } });
    await rejects(synth.synthesizeVoice('Test'), /requires GEMINI_API_KEY/);
  });

  it('initializes with default Egyptian/Arabic options', () => {
    const synth = new VoiceSynthesizer();
    expect(synth).toBeDefined();
  });

  it('preserves a valid Ogg Opus fixture from the fallback using deterministic auth and HTTP inputs', async () => {
    // A 166 ms mono Opus sample created with ffmpeg, then verified with ffprobe.
    const audio = Buffer.from(await Bun.file(new URL('./fixtures/valid-silence-opus.ogg', import.meta.url)).arrayBuffer());
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
    let authCalls = 0;
    const synth = new VoiceSynthesizer({
      vertexOnly: false,
      languageCode: 'ar-XA',
      ssmlGender: 'MALE',
      authProvider: async () => {
        authCalls++;
        return { token: 'local-test-token', project: 'local-test-project' };
      },
      fetcher: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
        const body: unknown = JSON.parse(init.body);
        requests.push({ url, headers, body });
        if (url.includes('/models/gemini-3.8-flash-tts:generateContent')) {
          return Response.json({ error: { message: 'local simulated Gemini unavailability' } }, { status: 503 });
        }
        if (url === 'https://texttospeech.googleapis.com/v1/text:synthesize') {
          return Response.json({ audioContent: audio.toString('base64') });
        }
        throw new Error('Unexpected network endpoint in voice test');
      }
    });

    const result = await synth.synthesizeVoice('أهلاً بك يا فندم، أنا تحت أمرك');
    expect(result).toEqual(audio);
    expect(result.length).toBeGreaterThan(100);
    expect(result.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(result.includes(Buffer.from('OpusHead', 'ascii'))).toBe(true);
    expect(result.includes(Buffer.from('OpusTags', 'ascii'))).toBe(true);
    expect(authCalls).toBe(1);
    // Slice 8: streaming attempt, buffered attempt, then the Chirp fallback.
    expect(requests).toHaveLength(3);
    expect(requests[0]?.url).toContain(':streamGenerateContent');
    expect(requests[0]?.headers.get('Authorization')).toBe('Bearer local-test-token');
    expect(requests[2]?.headers.get('X-Goog-User-Project')).toBe('local-test-project');
    expect(requests[2]?.body).toMatchObject({ voice: { languageCode: 'ar-XA' } });
  });

  it('reports failure when both providers reject instead of silently passing without synthesized audio', async () => {
    const synth = new VoiceSynthesizer({
      vertexOnly: false,
      authProvider: async () => ({ token: 'local-test-token', project: 'local-test-project' }),
      fetcher: async () => Response.json({ error: { message: 'simulated provider unavailable' } }, {
        status: 503
      })
    });
    await rejects(synth.synthesizeVoice('Testing failure'), /Google Cloud Text-to-Speech fallback failed \(503\)/);
  });

  it('falls back to Chirp3-HD when Gemini TTS returns invalid audio that fails transcoding', async () => {
    const audio = Buffer.from(await Bun.file(new URL('./fixtures/valid-silence-opus.ogg', import.meta.url)).arrayBuffer());
    let chirpCalled = false;
    const synth = new VoiceSynthesizer({
      vertexOnly: false,
      authProvider: async () => ({ token: 'local-test-token', project: 'local-test-project' }),
      fetcher: async (url) => {
        if (url.includes('/models/gemini-3.8-flash-tts:generateContent')) {
          return Response.json({
            candidates: [{
              content: {
                parts: [{
                  inlineData: {
                    mimeType: 'audio/wav',
                    data: Buffer.from('corrupt-non-wav-payload').toString('base64')
                  }
                }]
              }
            }]
          });
        }
        if (url === 'https://texttospeech.googleapis.com/v1/text:synthesize') {
          chirpCalled = true;
          return Response.json({ audioContent: audio.toString('base64') });
        }
        throw new Error('Unexpected URL: ' + url);
      }
    });

    const result = await synth.synthesizeVoice('اختبار الصوت الاحتياطي');
    expect(chirpCalled).toBe(true);
    expect(result).toEqual(audio);
  });

  it.skipIf(process.env.RUN_LIVE_GOOGLE_TTS !== '1')('synthesizes an OGG Opus buffer against live Google TTS when explicitly configured', async () => {
    const synth = new VoiceSynthesizer({ languageCode: 'ar-XA', ssmlGender: 'MALE' });
    const buffer = await synth.synthesizeVoice('أهلاً بك يا فندم، أنا تحت أمرك');
    expect(buffer.length).toBeGreaterThan(100);
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('OggS');
  }, 60_000);

});

it('sends profile style separately, preserves tags and voice IDs, and never changes identity on a failed profile request', async () => {
  const requests: {url:string; body:unknown}[] = [];
  const synth = new VoiceSynthesizer({
    authProvider: async()=>({token:'test-token',project:'test-project'}),
    fetcher: async(url,init)=>{
      requests.push({url,body:JSON.parse(typeof init?.body === 'string' ? init.body : '{}')});
      return new Response(null,{status:503});
    }
  });
  await rejects(synth.synthesizeVoice('أهلاً <short pause> بيك', {
    id:'test',name:'Egyptian',voice:'voice_ExampleID',model:'gemini-3.8-flash-lite-tts',style:'warm, measured',enabled:true,
    // Slice 9: a designed voice speaks only with its consented record.
    designed:{provider:'google',providerVoiceId:'voice_ExampleID',createdBy:'owner',createdAt:'2026-12-20T00:00:00.000Z',consent:{attested:true,statement:'synthetic-voice-design-v1',attestedAt:'2026-12-20T00:00:00.000Z'}}
  }), /503/);
  // Slice 8: the streaming attempt and its buffered same-model retry both
  // carry the profile identity; neither falls back to Chirp.
  expect(requests).toHaveLength(2);
  expect(requests[0]?.url).toContain('gemini-3.8-flash-lite-tts:streamGenerateContent');
  expect(requests[1]?.url).toContain('gemini-3.8-flash-lite-tts:generateContent');
  for (const request of requests) {
    expect(request.body).toMatchObject({
      contents:[{parts:[{text:'أهلاً <short pause> بيك',speechMetadata:{style:'warm, measured'}}]}],
      generationConfig:{speechConfig:{voiceConfig:{voice:'voice_ExampleID'}}}
    });
  }
});

it('never falls back on Gemini authentication rejection', async () => {
  let calls=0;
  const synth=new VoiceSynthesizer({
    authProvider:async()=>({token:'test-token',project:'test-project'}),
    fetcher:async()=>{calls++;return new Response(null,{status:401});}
  });
  await rejects(synth.synthesizeVoice('Hello'), /401/);
  expect(calls).toBe(1);
});

it('creates a stored designed or remixed voice using the documented Voices API and does not retry failures', async () => {
  const requests: {url:string;body:unknown}[] = [];
  const synth = new VoiceSynthesizer({
    authProvider:async()=>({token:'test-token',project:'test-project'}),
    fetcher:async(url,init)=>{
      requests.push({url,body:JSON.parse(typeof init?.body === 'string' ? init.body : '{}')});
      return requests.length < 3 ? Response.json({id:'voice_test-id'}) : new Response(null,{status:503});
    }
  });
  const consent = { attested: true as const, createdBy: 'owner' as const };
  expect((await synth.createDesignedVoice('Ahmed','An Egyptian Arabic voice',undefined,consent)).providerVoiceId).toBe('voice_test-id');
  expect((await synth.createDesignedVoice('Ahmed','Lower pitch','Kore',consent)).providerVoiceId).toBe('voice_test-id');
  await rejects(synth.createDesignedVoice('Ahmed','Calm',undefined,consent),/503/);
  expect(requests).toHaveLength(3);
  expect(requests[0]).toEqual({url:'https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/voices',body:{store:true,voice:{type:'VOICE_TYPE_PROMPTED',displayName:'Ahmed',prompted:{input:'An Egyptian Arabic voice'}}}});
  expect(requests[1]?.body).toMatchObject({voice:{prompted:{input:'Lower pitch',baseVoice:'Kore'}}});
});

it('Vertex-only audio never falls back to Cloud Text-to-Speech', async () => {
  const urls:string[]=[];
  const synth=new VoiceSynthesizer({
    vertexOnly:true,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    fetcher:async(url)=>{urls.push(url);return new Response(null,{status:503});}
  });
  await rejects(synth.synthesizeVoice('Hello'),/503/);
  // Slice 8: streaming + buffered attempts, both Vertex; never Chirp.
  expect(urls).toHaveLength(2);
  expect(urls[0]).toContain('aiplatform.googleapis.com');
  expect(urls[1]).toContain('aiplatform.googleapis.com');
});
