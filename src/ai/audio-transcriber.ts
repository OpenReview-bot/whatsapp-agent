import type { LlmProvider } from './providers/llm-provider';

export class AudioTranscriber {
  constructor(private provider: LlmProvider) {}

  /**
   * Transcribes a WhatsApp audio message buffer using provider multimodal inference
   */
  async transcribeAudio(audioBuffer: Buffer | Uint8Array, mimeType = 'audio/ogg; codecs=opus'): Promise<{
    transcription: string;
    summary?: string;
    languageDetected?: string;
  }> {
    const base64Audio = Buffer.isBuffer(audioBuffer)
      ? audioBuffer.toString('base64')
      : Buffer.from(audioBuffer).toString('base64');

    const prompt = `أنت مساعد خبير وموديرتور ذكي. مهمتك هي تفريغ هذا المقطع الصوتي الوارد من تطبيق واتساب بدقة شديدة باللغة العربية (سواء كانت لهجة عامية مصرية أو خليجية أو فصحى أو إنجليزية).
قم بإرجاع النتيجة بتنسيق JSON التالي فقط بدون أي علامات ماركداون إضافية:
{
  "transcription": "النص الحرفي الدقيق لما قيل في الرسالة الصوتية",
  "summary": "ملخص سريع للنقطة الأساسية في جملة واحدة",
  "language": "اللهجة أو اللغة المكتشفة"
}`;

    const primaryModel = this.provider.models.purposes.transcription;
    const transcribe = (model: string) => this.provider.generate([
      {
        role: 'user',
        parts: [
          { type: 'media', mimeType, data: base64Audio },
          { type: 'text', text: prompt }
        ]
      }
    ], {
      model,
      responseMimeType: 'application/json'
    });
    let response;
    try {
      response = await transcribe(primaryModel);
    } catch {
      // Graceful fallback to the provider's transcription fallback model.
      response = await transcribe(this.provider.models.purposes.transcriptionFallback);
    }

    try {
      const parsed = JSON.parse(response.text);
      return {
        transcription: parsed.transcription || response.text,
        summary: parsed.summary,
        languageDetected: parsed.language
      };
    } catch {
      return { transcription: response.text.trim() };
    }
  }
}
