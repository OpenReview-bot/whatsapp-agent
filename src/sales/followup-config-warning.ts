import { isMetaTemplateName } from '../domain/meta-template-name';
import type { SalesFollowUpConfigWarning } from './types';

/**
 * #509 remainder: the owner-visible follow-up configuration warning.
 *
 * A brand with the sales agent enabled but no usable follow-up template
 * silently loses every scheduled follow-up (`no_followup_template`). The
 * warning is derived from the stored config alone, so every surface (API,
 * MCP, dashboard) resolves the same state from the same inputs.
 */
export function resolveFollowUpConfigWarning(config: {
  enabled: boolean;
  followUpTemplate: string;
}): SalesFollowUpConfigWarning | null {
  if (!config.enabled) return null;
  const template = config.followUpTemplate.trim();
  if (template === '') {
    return {
      code: 'missing_template',
      reason: 'no_followup_template',
      message:
        'Sales follow-ups are enabled but no follow-up template is configured, so no follow-up will be scheduled. Set an approved Meta template name to enable follow-ups.',
      field: 'followUpTemplate'
    };
  }
  if (!isMetaTemplateName(template)) {
    return {
      code: 'invalid_template',
      reason: 'invalid_followup_template',
      message:
        'The configured follow-up template is not a valid Meta template name (a lowercase letter, then lowercase letters, digits or underscores), so no follow-up will be scheduled.',
      field: 'followUpTemplate'
    };
  }
  return null;
}
