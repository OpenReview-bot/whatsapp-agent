import type { ToolRegistry } from './tools';
import { ownerActor } from './turn-actor';

export interface ApprovedToolCall {
  namespacedName: string;
  args: Record<string, unknown>;
}

export type ApprovedHarnessToolResult =
  | { ok: true; output: unknown }
  | { ok: false; error: string };

/**
 * #439: executes a harness tool call the owner approved from a draft. Approval
 * is an owner-lane act, so the run carries no customerChatId; the stable
 * idempotency key keeps write approvals safe to retry. Before this, harness
 * tool drafts were sent to the external MCP manager, which never held them.
 */
export async function executeApprovedHarnessTool(
  registry: ToolRegistry,
  toolCall: ApprovedToolCall,
  draftId: string
): Promise<ApprovedHarnessToolResult> {
  const brandId = registry.brands().find((brand) =>
    registry.list(brand).some((tool) => tool.name === toolCall.namespacedName)
  );
  if (!brandId) {
    return { ok: false, error: `Harness tool '${toolCall.namespacedName}' is not registered` };
  }
  try {
    const result = await registry.run({
      brandId,
      toolName: toolCall.namespacedName,
      workflowId: `approval:${draftId}`,
      idempotencyKey: `approval:${draftId}:${toolCall.namespacedName}`,
      input: toolCall.args,
      // #960: the owner's approval is what lets this call run, so it runs as the owner.
      actor: ownerActor('approval'),
    });
    if (result.status !== 'confirmed') {
      return { ok: false, error: result.reason ?? `Harness tool '${toolCall.namespacedName}' outcome is uncertain` };
    }
    return { ok: true, output: result.output };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
