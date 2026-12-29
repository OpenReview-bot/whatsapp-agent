import type { Hono } from 'hono';
import { CustomFieldError, isCustomFieldType, type CustomFieldDefinitionInput } from './custom-fields';
import { isRecord, type CrmRoutesDeps } from './crm-route-support';

/**
 * #924 owner routes for custom contact fields. There is deliberately no
 * DELETE: fields archive so historical values survive. Values are owner
 * data and never appear in logs or error messages.
 */
export function registerCrmCustomFieldRoutes(app: Hono, deps: CrmRoutesDeps): void {
  const { crmStore } = deps;

  app.get('/api/crm/custom-fields', (c) => {
    const includeArchived = c.req.query('includeArchived') !== 'false';
    return c.json({ fields: crmStore.listCustomFields(includeArchived) });
  });

  app.post('/api/crm/custom-fields', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    if (!isCustomFieldType(body.type)) {
      return c.json({ error: 'Field type must be one of: text, number, date, option, boolean' }, 400);
    }
    try {
      const field = crmStore.createCustomField(definitionInput(body));
      return c.json({ field }, 201);
    } catch (error) {
      return customFieldErrorResponse(c, error);
    }
  });

  app.patch('/api/crm/custom-fields/:id', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Invalid JSON body' }, 400);
    try {
      const field = crmStore.updateCustomField(c.req.param('id'), definitionPatch(body));
      return c.json({ field });
    } catch (error) {
      return customFieldErrorResponse(c, error);
    }
  });

  app.post('/api/crm/custom-fields/:id/archive', (c) => {
    try {
      return c.json({ field: crmStore.archiveCustomField(c.req.param('id')) });
    } catch (error) {
      return customFieldErrorResponse(c, error);
    }
  });

  app.post('/api/crm/custom-fields/:id/restore', (c) => {
    try {
      return c.json({ field: crmStore.restoreCustomField(c.req.param('id')) });
    } catch (error) {
      return customFieldErrorResponse(c, error);
    }
  });

  app.get('/api/crm/contacts/:chatId/custom-fields', (c) => {
    return c.json({ values: crmStore.getContactCustomFields(c.req.param('chatId')) });
  });

  app.put('/api/crm/contacts/:chatId/custom-fields', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body) || !isRecord(body.values)) {
      return c.json({ error: 'Body must be { values: { <fieldKey>: <value> } }' }, 400);
    }
    try {
      const values = crmStore.setContactCustomFields(c.req.param('chatId'), body.values, 'owner');
      return c.json({ values });
    } catch (error) {
      return customFieldErrorResponse(c, error);
    }
  });

  app.get('/api/crm/contacts/:chatId/custom-fields/events', (c) => {
    const limit = Number(c.req.query('limit') ?? 200);
    return c.json({
      events: crmStore.listCustomFieldEvents(
        c.req.param('chatId'),
        Number.isFinite(limit) ? limit : 200,
      ),
    });
  });
}

function definitionInput(body: Record<string, unknown>): CustomFieldDefinitionInput {
  return {
    key: typeof body.key === 'string' ? body.key : '',
    label: typeof body.label === 'string' ? body.label : '',
    type: isCustomFieldType(body.type) ? body.type : 'text',
    helpText: typeof body.helpText === 'string' ? body.helpText : undefined,
    required: body.required === true,
    options: Array.isArray(body.options)
      ? body.options.filter((option): option is string => typeof option === 'string')
      : undefined,
    position: typeof body.position === 'number' ? body.position : undefined,
  };
}

function definitionPatch(body: Record<string, unknown>): Partial<CustomFieldDefinitionInput> {
  const patch: Partial<CustomFieldDefinitionInput> = {};
  if (typeof body.key === 'string') patch.key = body.key;
  if (typeof body.label === 'string') patch.label = body.label;
  if (isCustomFieldType(body.type)) patch.type = body.type;
  if (typeof body.helpText === 'string') patch.helpText = body.helpText;
  if (typeof body.required === 'boolean') patch.required = body.required;
  if (Array.isArray(body.options)) {
    patch.options = body.options.filter((option): option is string => typeof option === 'string');
  }
  if (typeof body.position === 'number') patch.position = body.position;
  return patch;
}

function customFieldErrorResponse(
  c: { json: (body: unknown, status: 400 | 404) => Response },
  error: unknown,
): Response {
  if (error instanceof CustomFieldError) {
    const status = error.message === 'Custom field not found' ? 404 : 400;
    return c.json({ error: error.message }, status);
  }
  throw error;
}
