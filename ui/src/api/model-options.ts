import type { LlmModelOption } from './types';

/** Offline fallback for the Settings model picker; the live list comes from /api/status llmProvider.supportedModels. */
export const SUPPORTED_MODELS_FALLBACK: readonly LlmModelOption[] = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    generation: 4,
    tier: 'flagship',
    description: 'Flagship frontier model for deep reasoning, complex logic, and architecture',
    recommendedRole: 'Deep reasoning, complex dispute resolution, advanced logic'
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    generation: 4,
    tier: 'frontier',
    description: 'Balanced frontier workhorse for software engineering and conversation moderation',
    recommendedRole: 'Primary agent persona, complex inquiries, long conversation context'
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    generation: 4,
    tier: 'workhorse',
    description: 'High-speed execution model built for rapid agentic workflows and everyday tasks',
    recommendedRole: 'Fast agent turns, standard inquiries, high-throughput routing'
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    generation: 4,
    tier: 'multimodal',
    description: 'Low-latency multimodal execution engine for fast vision and audio processing',
    recommendedRole: 'Multimodal analysis, audio transcription, image inspection'
  },
  {
    id: 'gemini-4-flash',
    name: 'Gemini 4 Flash',
    generation: 4,
    tier: 'workhorse',
    description: 'Fast, responsive execution tier for high-frequency conversation turns',
    recommendedRole: 'General fast execution'
  },
  {
    id: 'gemini-4-pro',
    name: 'Gemini 4 Pro',
    generation: 4,
    tier: 'frontier',
    description: 'Advanced frontier model for complex reasoning and enterprise workloads',
    recommendedRole: 'Enterprise reasoning & compliance'
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    generation: 3,
    tier: 'legacy',
    description: 'Fast standard model from previous generation',
    recommendedRole: 'Legacy fallback & high-speed backup'
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    generation: 3,
    tier: 'legacy',
    description: 'Capable reasoning model from previous generation',
    recommendedRole: 'Legacy reasoning backup'
  }
];
