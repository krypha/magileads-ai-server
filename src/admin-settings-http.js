// The admin routes behind the app's "Assistant IA" settings screen
// (2026-11-30): the models per tier, the free fallbacks and the domains that
// get the included AI — read, saved, checked against OpenRouter's catalogue,
// and tried on one tool call before anyone relies on them.
//
// Platform admins only (`level === "admin"`, the operator's own level), so a
// customer, a reseller or a white-label user cannot change what everybody runs.

import { currentSettings, setSettings, validateSettings } from './ai-settings.js';
import { includedOrigins } from './included-quota.js';
import { environmentModels, resolveIncludedModel, resolveModels } from './model-providers.js';

const OPENROUTER = (process.env.AI_API_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const CATALOG_TTL_MS = 10 * 60_000;
let catalog = { at: 0, models: null };

/** OpenRouter's models that call tools — the assistant cannot work without. Cached 10 minutes. */
export async function toolModels(fetcher = fetch) {
  if (catalog.models && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.models;
  const response = await fetcher(`${OPENROUTER}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('catalog_unavailable');
  const body = await response.json();
  const models = (body.data ?? [])
    .filter(model => (model.supported_parameters ?? []).includes('tools'))
    .map(model => ({
      id: model.id,
      name: model.name ?? model.id,
      free: model.id.endsWith(':free'),
      context: model.context_length ?? null,
      // Per million tokens, as OpenRouter's own pages show them.
      prompt_usd: Number(model.pricing?.prompt ?? 0) * 1_000_000,
      completion_usd: Number(model.pricing?.completion ?? 0) * 1_000_000,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  catalog = { at: Date.now(), models };
  return models;
}

function adminState(store) {
  const stored = currentSettings();
  const environment = environmentModels();
  return {
    ok: true,
    shared: store.shared,
    stored: {
      simple: stored.simple, included: stored.included, complex: stored.complex,
      free: stored.free, includedOrigins: stored.includedOrigins,
    },
    environment: { ...environment, includedOrigins: includedOrigins(process.env.AI_INCLUDED_ORIGINS ?? '') },
    effective: {
      simple: resolveModels('openrouter', 'simple')[0] ?? null,
      included: resolveIncludedModel(),
      complex: resolveModels('openrouter', 'complex')[0] ?? null,
      free: resolveModels('openrouter', 'free'),
      includedOrigins: includedOrigins(),
    },
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
  };
}

/**
 * The handlers, given what the server already has: authentication, the JSON
 * writer, the body reader, the settings store and the two platform keys.
 */
export function adminSettingsRoutes({ authenticate, json, readBody, store, keys }) {
  async function admin(req, res, cors) {
    const caller = await authenticate(req, res, cors);
    if (!caller) return null;
    if (caller.profile.level !== 'admin') {
      json(res, 403, { ok: false, errorKey: 'admin_only' }, cors);
      return null;
    }
    return caller;
  }

  async function getSettings(req, res, cors) {
    if (!await admin(req, res, cors)) return;
    return json(res, 200, adminState(store), cors);
  }

  async function putSettings(req, res, cors) {
    const caller = await admin(req, res, cors);
    if (!caller) return;
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { ok: false, errorKey: 'invalid_json' }, cors); }
    const checked = validateSettings(body);
    if (checked.error) return json(res, 400, { ok: false, errorKey: checked.error, field: checked.field ?? null }, cors);

    // Every model named must exist on OpenRouter and call tools — a typo here
    // would break the assistant for every account. Skipped only when the
    // catalogue itself cannot be read, rather than blocking every save.
    let known = null;
    try { known = new Set((await toolModels()).map(model => model.id)); } catch { /* catalogue down */ }
    if (known) {
      const named = [checked.value.simple, checked.value.included, checked.value.complex, ...(checked.value.free ?? [])]
        .filter(Boolean).filter(model => model !== 'openrouter/free');
      const unknown = named.find(model => !known.has(model));
      if (unknown) return json(res, 400, { ok: false, errorKey: 'unknown_model', model: unknown }, cors);
    }

    const saved = {
      ...checked.value,
      updatedAt: new Date().toISOString(),
      updatedBy: {
        id: caller.accountId,
        name: [caller.profile.first_name ?? caller.profile.firstname, caller.profile.last_name ?? caller.profile.lastname]
          .filter(Boolean).join(' ') || null,
        email: caller.profile.email ?? null,
      },
    };
    try {
      await store.save(saved);
    } catch {
      return json(res, 502, { ok: false, errorKey: 'settings_store_unavailable' }, cors);
    }
    setSettings(saved);
    return json(res, 200, adminState(store), cors);
  }

  async function getCatalog(req, res, cors) {
    if (!await admin(req, res, cors)) return;
    try {
      return json(res, 200, { ok: true, models: await toolModels() }, cors);
    } catch {
      return json(res, 502, { ok: false, errorKey: 'catalog_unavailable' }, cors);
    }
  }

  /**
   * One short targeting turn with one tool, on the key the model would run
   * on: the free key for a `:free` model, the included one otherwise. Costs
   * a fraction of a cent on a paid model.
   */
  async function testModel(req, res, cors) {
    if (!await admin(req, res, cors)) return;
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { ok: false, errorKey: 'invalid_json' }, cors); }
    const model = typeof body?.model === 'string' ? body.model.trim() : '';
    if (!model || model.length > 160) return json(res, 400, { ok: false, errorKey: 'invalid_model' }, cors);
    const key = model.endsWith(':free') ? keys.free : keys.paid;
    if (!key) return json(res, 412, { ok: false, errorKey: 'platform_key_missing' }, cors);
    const started = Date.now();
    try {
      const response = await fetch(`${OPENROUTER}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: 300,
          messages: [
            { role: 'system', content: 'Tu es un assistant de ciblage. Appelle update_targeting avec la cible.' },
            { role: 'user', content: 'Directeurs commerciaux en France.' },
          ],
          tools: [{
            type: 'function',
            function: {
              name: 'update_targeting',
              description: 'Record the targeting criteria understood so far.',
              parameters: {
                type: 'object',
                properties: { source: { type: 'string' }, job_titles: { type: 'array', items: { type: 'string' } } },
                required: ['source'],
              },
            },
          }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const result = await response.json().catch(() => ({}));
      const ms = Date.now() - started;
      if (!response.ok) {
        return json(res, 200, { ok: true, works: false, ms, status: response.status,
          error: String(result.error?.message ?? 'error').slice(0, 200) }, cors);
      }
      const toolCalled = Boolean(result.choices?.[0]?.message?.tool_calls?.length);
      return json(res, 200, { ok: true, works: toolCalled, ms, status: response.status, toolCalled }, cors);
    } catch (error) {
      return json(res, 200, { ok: true, works: false, ms: Date.now() - started, status: 0,
        error: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' }, cors);
    }
  }

  return { getSettings, putSettings, getCatalog, testModel };
}
