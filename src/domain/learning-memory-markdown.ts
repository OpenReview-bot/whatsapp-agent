import type { CustomerProfile, FailureLogEntry, NotebookState, WorkbookState } from './learning-memory-types';

/* #270: the workbook and notebook markdown formats, split out of learning-memory.ts. */

export function formatWorkbook(state: WorkbookState): string {
  let md = `# WORKBOOK: PROCEDURAL RULES & EXECUTION GUARDRAILS\n\n`;

  md += `## [Best Practices Developed]\n`;
  if (state.bestPractices.length === 0) {
    md += `_No best practices recorded yet._\n\n`;
  } else {
    md += state.bestPractices.map(p => `- ${p}`).join('\n') + `\n\n`;
  }

  md += `## [Failure Logs & Corrective Actions]\n`;
  if (state.failureLogs.length === 0) {
    md += `_No failure logs recorded yet._\n\n`;
  } else {
    md += state.failureLogs.map(l => {
      return `- [${l.timestamp}] Incident: ${l.incident} | Root Cause: ${l.rootCause} | Action: ${l.correctiveAction}`;
    }).join('\n') + `\n\n`;
  }

  md += `## [Enforced Execution Rules]\n`;
  if (state.enforcedRules.length === 0) {
    md += `_No enforced rules recorded yet._\n\n`;
  } else {
    md += state.enforcedRules.map((r, i) => `${i + 1}. ${r}`).join('\n') + `\n`;
  }

  return md;
}

export function parseWorkbook(md: string): WorkbookState {
  const bestPractices: string[] = [];
  const failureLogs: FailureLogEntry[] = [];
  const enforcedRules: string[] = [];

  const bpMatch = md.match(/## \[Best Practices Developed\]([\s\S]*?)(?=## \[|$)/i);
  if (bpMatch && bpMatch[1]) {
    const lines = bpMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-') && !trimmed.includes('_No best practices')) {
        bestPractices.push(trimmed.replace(/^-\s*/, '').trim());
      }
    }
  }

  const flMatch = md.match(/## \[Failure Logs & Corrective Actions\]([\s\S]*?)(?=## \[|$)/i);
  if (flMatch && flMatch[1]) {
    const lines = flMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- [') && !trimmed.includes('_No failure logs')) {
        // Parse: - [timestamp] Incident: ... | Root Cause: ... | Action: ...
        const parts = trimmed.split('|');
        const timeIncident = parts[0]?.match(/-\s*\[(.*?)\]\s*Incident:\s*(.*)/i);
        const timestamp = timeIncident?.[1] ?? new Date().toISOString();
        const incident = (timeIncident?.[2] ?? parts[0] ?? '').trim();
        const rootCause = (parts[1] || '').replace(/Root Cause:\s*/i, '').trim();
        const correctiveAction = (parts[2] || '').replace(/Action:\s*/i, '').trim();

        failureLogs.push({ timestamp, incident, rootCause, correctiveAction });
      }
    }
  }

  const erMatch = md.match(/## \[Enforced Execution Rules\]([\s\S]*?)(?=## \[|$)/i);
  if (erMatch && erMatch[1]) {
    const lines = erMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\d+\./.test(trimmed) || (trimmed.startsWith('-') && !trimmed.includes('_No enforced rules'))) {
        const ruleText = trimmed.replace(/^(\d+\.|-)\s*/, '').trim();
        if (ruleText) enforcedRules.push(ruleText);
      }
    }
  }

  return { bestPractices, failureLogs, enforcedRules };
}

export function formatNotebook(state: NotebookState): string {
  let md = `# NOTEBOOK: EPHEMERAL FACTS & USER CONTEXT PROFILES\n\n`;

  md += `## [Active Thread Semantics & Context]\n`;
  if (state.threadSemantics.length === 0) {
    md += `_No active thread semantics recorded yet._\n\n`;
  } else {
    md += state.threadSemantics.map(s => `- ${s}`).join('\n') + `\n\n`;
  }

  md += `## [Customer Profiles & Ephemeral Facts]\n`;
  const profileEntries = Object.entries(state.customerProfiles);
  if (profileEntries.length === 0) {
    md += `_No customer profiles recorded yet._\n\n`;
  } else {
    for (const [chatId, profile] of profileEntries) {
      md += `### ${chatId}\n`;
      md += `- Stage: ${profile.stage || 'lead'}\n`;
      if (profile.traits && profile.traits.length > 0) {
        md += `- Traits:\n`;
        for (const trait of profile.traits) {
          md += `  * ${trait}\n`;
        }
      }
      md += `\n`;
    }
  }

  md += `## [Business & Market Insights Discovered]\n`;
  if (state.businessInsights.length === 0) {
    md += `_No business insights recorded yet._\n\n`;
  } else {
    md += state.businessInsights.map(bi => `- ${bi}`).join('\n') + `\n`;
  }

  return md;
}

export function parseNotebook(md: string): NotebookState {
  const threadSemantics: string[] = [];
  const customerProfiles: Record<string, CustomerProfile> = {};
  const businessInsights: string[] = [];

  const tsMatch = md.match(/## \[Active Thread Semantics & Context\]([\s\S]*?)(?=## \[|$)/i);
  if (tsMatch && tsMatch[1]) {
    const lines = tsMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-') && !trimmed.includes('_No active thread semantics')) {
        threadSemantics.push(trimmed.replace(/^-\s*/, '').trim());
      }
    }
  }

  const cpMatch = md.match(/## \[Customer Profiles & Ephemeral Facts\]([\s\S]*?)(?=## \[|$)/i);
  if (cpMatch && cpMatch[1]) {
    const section = cpMatch[1];
    const chatBlocks = section.split(/(?=###\s+)/);
    for (const block of chatBlocks) {
      const headerMatch = block.match(/###\s+(\S+)/);
      if (headerMatch && headerMatch[1]) {
        const chatId = headerMatch[1].trim();
        const stageMatch = block.match(/- Stage:\s*([^\n]+)/i);
        const stage = stageMatch?.[1]?.trim() || 'lead';
        const traits: string[] = [];
        const traitMatches = block.match(/\*\s+([^\n]+)/g);
        if (traitMatches) {
          for (const tm of traitMatches) {
            traits.push(tm.replace(/^\*\s*/, '').trim());
          }
        }
        customerProfiles[chatId] = { traits, stage, updatedAt: Date.now() };
      }
    }
  }

  const biMatch = md.match(/## \[Business & Market Insights Discovered\]([\s\S]*?)(?=## \[|$)/i);
  if (biMatch && biMatch[1]) {
    const lines = biMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-') && !trimmed.includes('_No business insights')) {
        businessInsights.push(trimmed.replace(/^-\s*/, '').trim());
      }
    }
  }

  return { threadSemantics, customerProfiles, businessInsights };
}
