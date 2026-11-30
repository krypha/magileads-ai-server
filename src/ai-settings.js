// The assistant's models and the domains that get the included AI, set from
// the app by a platform admin rather than in .env (asked for 2026-11-30:
// every change meant asking DevOps for a redeploy).
//
// Stored as one JSON value in Redis (REDIS_URL, the store the included-AI
// quota already uses), read at startup and every 30 s, so every instance picks
// a change up within half a minute. A field left `null` falls back to the
// environment, which stays the default: an empty store behaves exactly as
// before. Without Redis the settings live in this process only and are lost
// on restart — the admin screen says so (`shared`).

import { RedisClient } from './redis-client.js';

// A leading `~` is OpenRouter's alias form (`~deepseek/deepseek-v4-flash-latest`).
export const MODEL_ID = /^~?[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;
export const MAX_FREE_MODELS = 6;
export const MAX_ORIGINS = 30;
const HOST = /^[a-z0-9.-]+(:\d{1,5})?$/i;

/** The key the settings live under — another one for a local server sharing prod's Redis. */
export function settingsKey(value = process.env.AI_SETTINGS_KEY) {
  return value?.trim() || 'ai:settings';
}

const EMPTY = Object.freeze({
  simple: null, included: null, complex: null, free: null, includedOrigins: null,
  updatedAt: null, updatedBy: null,
});

let current = EMPTY;

/** The stored value of one setting, or null for "use the environment". */
export function settingOverride(name) {
  return current[name] ?? null;
}

/** For tests, and after a save. */
export function setSettings(next) {
  current = next ? { ...EMPTY, ...next } : EMPTY;
}

export function currentSettings() {
  return current;
}

/** `https://app.example.com/x` → `app.example.com`, as `includedOrigins` reads them. */
export function normalizeOrigin(entry) {
  return String(entry).trim().replace(/^["']+|["']+$/g, '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '');
}

/**
 * A settings document as the admin sent it, checked. Every field is optional;
 * `null` puts it back on the environment. Returns `{ value }` or `{ error }`.
 */
export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalid_settings' };
  const value = {};
  for (const tier of ['simple', 'included', 'complex']) {
    const model = input[tier];
    if (model === undefined || model === null || model === '') { value[tier] = null; continue; }
    if (typeof model !== 'string' || model.length > 160 || !MODEL_ID.test(model.trim())) {
      return { error: 'invalid_model', field: tier };
    }
    value[tier] = model.trim();
  }
  if (input.free === undefined || input.free === null) value.free = null;
  else {
    if (!Array.isArray(input.free) || input.free.length > MAX_FREE_MODELS) return { error: 'invalid_free_models', field: 'free' };
    const free = [...new Set(input.free.map(model => String(model).trim()).filter(Boolean))];
    // The free list runs on the free key: a paid slug there would be billed to
    // a key with no budget, or refused.
    if (free.some(model => !MODEL_ID.test(model) || !(model.endsWith(':free') || model === 'openrouter/free'))) {
      return { error: 'invalid_free_models', field: 'free' };
    }
    value.free = free.length ? free : null;
  }
  if (input.includedOrigins === undefined || input.includedOrigins === null) value.includedOrigins = null;
  else {
    if (!Array.isArray(input.includedOrigins) || input.includedOrigins.length > MAX_ORIGINS) {
      return { error: 'invalid_origins', field: 'includedOrigins' };
    }
    const origins = [...new Set(input.includedOrigins.map(normalizeOrigin).filter(Boolean))];
    if (origins.some(origin => origin !== '*' && !HOST.test(origin))) return { error: 'invalid_origins', field: 'includedOrigins' };
    value.includedOrigins = origins.length ? origins : null;
  }
  return { value };
}

export class SettingsStore {
  constructor(client, key = settingsKey()) {
    this.client = client;
    this.key = key;
    this.memory = null;
  }

  get shared() {
    return this.client !== null;
  }

  async load() {
    if (!this.client) return this.memory;
    const raw = await this.client.send('GET', [this.key]);
    if (!raw) return null;
    try { return JSON.parse(String(raw)); } catch { return null; }
  }

  async save(settings) {
    if (!this.client) { this.memory = settings; return; }
    await this.client.send('SET', [this.key, JSON.stringify(settings)]);
  }
}

export function createSettingsStore(url = process.env.REDIS_URL?.trim()) {
  if (!url) return new SettingsStore(null);
  try {
    return new SettingsStore(new RedisClient(url));
  } catch {
    return new SettingsStore(null);
  }
}

/** Reads the store now and every `everyMs`; a failed read keeps what was there. */
export async function startSettingsRefresh(store, everyMs = 30_000) {
  const refresh = async () => {
    try { setSettings(await store.load()); } catch { /* keep the last known settings */ }
  };
  await refresh();
  const timer = setInterval(refresh, everyMs);
  timer.unref?.();
  return refresh;
}
