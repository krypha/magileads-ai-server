import { cardsForTool, changesData } from './cards.js';
/**
 * Magileads AI Assistant — standalone streaming server.
 *
 * Same behaviour as the Next.js route /api/ai/chat, but usable from ANY front-end.
 * Runs on Bun or Node 18+ (zero dependencies, uses node:http + global fetch).
 *
 *   POST /ai/chat   -> SSE stream (text deltas + tool events)
 *   GET  /health    -> { ok: true }
 *   GET  /ai/meta   -> tool labels (handy for the front-end indicator)
 *
 * AUTH — the caller sends its OWN Magileads credentials:
 *   Authorization: Bearer <magileads access_token>   (what the React app already has)
 *   or  X-API-Key: <magileads api key>
 * Those credentials read the caller's AI integration from Magileads and
 * execute tools server-side. They are NEVER put in the model context.
 *
 * This server does NOT refresh tokens: the React front already owns that logic
 * (axios interceptor + Web Locks). If the token is expired we answer 401 with
 * { state_message: "token_expired" } so the caller refreshes and retries.
 */

import http from "node:http";
import { getMe, listAiIntegrations } from "./magileads.js";
import { AI_TOOLS, TOOL_LABELS, CREATES_LIST, createsListForTool, executeTool } from "./tools.js";
import { buildSystemPrompt } from "./prompt.js";
import { assistantBrandName, brandIdentityInstruction, DEFAULT_BRAND } from "./branding.js";
import { KEY_TYPE_FOR_PROVIDER, MODEL_PROVIDERS, listProviderModels, readModelStream, resolveIncludedModel, resolveModels, selectedModel, upstreamRequest } from './model-providers.js';
import { approvedRunTool, approvedToolArgs, parseImportApproval } from './import-approval.js';
import { checkIncludedBudget, sharedPromptTooLarge, RequestBudget, INCLUDED_MAX_PRICE, FREE_MAX_PRICE, INCLUDED_REQUEST_USD } from './included-budget.js';
import { DailyQuota, MemoryQuotaStore, createQuotaStore, includedOrigins, paidOriginAllowed } from './included-quota.js';
import { redactHiddenAuditText } from './assistant-policy.js';
import { IncludedWorkload } from './request-policy.js';
import { usageLimitsEnabled } from './usage-policy.js';
import { documentReceipt } from './documents.js';
import { readPrmPageContext } from './prm.js';
import { normalizeTargeting, ownConnectionsOnly, readImportTargeting, runSalesNavigator, usableLinkedInAccount } from './import-targeting.js';
import { languageInstruction } from './language.js';
import { createSettingsStore, settingsKey, startSettingsRefresh } from './ai-settings.js';
import { adminSettingsRoutes } from './admin-settings-http.js';

const PORT = Number(process.env.PORT) || 8787;
const AI_API_KEY = process.env.AI_API_KEY;
const AI_MODEL = process.env.AI_MODEL;
const AI_MODEL_COMPLEX = process.env.AI_MODEL_COMPLEX;
const ALLOW_CUSTOM_MODEL = process.env.ALLOW_CUSTOM_MODEL !== "false";

/** Statuts upstream pour lesquels un autre modèle candidat vaut le coup. */
const RETRIABLE_UPSTREAM = [402, 404, 429, 502, 503];

// "*" allows any origin (dev). In production list your front origins, comma-separated.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_MESSAGES = 50;
const MAX_CONTENT = 16_000;
const MAX_ROUNDS = 6; // normal-mode tool rounds, followed by a final synthesis
const CALL_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 15_000;
// Transport safeguard, not a model/context budget. Large personal-key
// histories must pass through intact; authenticate before buffering them.
const MAX_BODY_BYTES = 8_000_000;
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN) || 20;
const IMPORT_CONTEXT_PREFIX = '[Contexte : je suis sur la page de création de liste';
const IMPORT_READ_TOOLS = new Set([
  'search_linkedin_locations', 'search_linkedin_industries',
  'create_document',
  'update_targeting', 'count_database_targeting', 'ask_linkedin_account',
  'list_contact_lists', 'ask_contact_list', 'get_contact_list', 'list_linkedin_accounts', 'get_account_overview',
]);
const IMPORT_ONLY_TOOLS = new Set([
  'update_targeting', 'count_database_targeting', 'run_database_targeting', 'run_sales_navigator_targeting',
]);
// Copying an existing segment is not a source extraction approved by import UI.
const IMPORT_RUN_TOOLS = new Set(CREATES_LIST.filter(name => name.startsWith('run_')));

function explicitImportApproval(messages, submitted) {
  const users = messages.filter(message => message.role === 'user');
  if (users.length < 2 || !messages.slice(0, -1).some(message => message.role === 'assistant')) return null;
  const last = messages.at(-1);
  if (last?.role !== 'user') return null;
  // The UI sends the reviewed destination and criteria independently of the
  // translated text. The server checks and enforces every supported field.
  if (submitted != null) return parseImportApproval(submitted);
  const text = last.content.trim();
  if (!/^(?:(?:oui|ok|d'accord)[,!.\s]+)?(?:je\s+)?(?:valide\b|go\b|c['’]est bon\b|la cible me convient\b)/i.test(text)) return null;
  if (/^(?:je\s+)?valide\s+pas\b|^(?:non|pas maintenant)\b/i.test(text)) return null;
  const name = text.match(/\bliste\s+[«"]([^»"]+)[»"]/i)?.[1]?.trim() ?? null;
  return { name, listId: null, criteria: null, filters: null, accountId: null };
}

/* --------------------------------- helpers -------------------------------- */

function corsHeaders(origin) {
  const allow =
    ALLOWED_ORIGINS.includes("*") || !origin
      ? origin || "*"
      : ALLOWED_ORIGINS.includes(origin)
        ? origin
        : null;
  if (!allow) return null; // origin not allowed
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

/**
 * Credentials of the CALLER (never a shared/global account).
 *
 * Both headers are kept when both are sent: the React app pairs
 * `Authorization: Bearer <main token>` with `X-API-Key: <switched-account token>`
 * when the user switched accounts. We forward the pair to Magileads so the
 * assistant always acts on the SAME account as the rest of the app.
 */
function readAuth(req) {
  const authz = req.headers["authorization"];
  const apiKey = req.headers["x-api-key"];
  const auth = {};
  if (typeof authz === "string" && /^Bearer\s+/i.test(authz)) {
    auth.accessToken = authz.replace(/^Bearer\s+/i, "").trim();
  }
  if (typeof apiKey === "string" && apiKey.trim()) auth.apiKey = apiKey.trim();
  return auth.accessToken || auth.apiKey ? auth : null;
}

async function authenticate(req, res, cors) {
  const auth = readAuth(req);
  if (!auth) {
    json(res, 401, { ok: false, errorKey: 'missing_credentials' }, cors);
    return null;
  }
  const me = await getMe(auth);
  if (!me.ok) {
    json(res, me.status === 0 ? 502 : me.status || 401,
      { ok: false, state_message: me.errorKey || 'unauthorized' }, cors);
    return null;
  }
  const profile = me.data?.user_profile ?? me.data ?? {};
  const accountId = Number(profile.id);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    json(res, 502, { ok: false, errorKey: 'account_id_unavailable' }, cors);
    return null;
  }
  return { auth, profile, accountId };
}

// Each account's daily share of the shared paid key (see included-quota.js).
let quotaStore;
try {
  quotaStore = await createQuotaStore();
} catch {
  // A malformed REDIS_URL: count here rather than not at all.
  console.error('[ai] REDIS_URL unusable, counting the included AI per process');
  quotaStore = { store: new MemoryQuotaStore(), shared: false };
}
const dailyQuota = new DailyQuota(quotaStore.store);

// The models and included domains a platform admin sets from the app
// (ai-settings.js): read now, then every 30 s; the environment is the default.
const settingsStore = createSettingsStore();
await startSettingsRefresh(settingsStore);
const adminRoutes = adminSettingsRoutes({
  authenticate,
  json,
  readBody,
  store: settingsStore,
  keys: {
    free: process.env.AI_API_KEY_FREE || AI_API_KEY || process.env.AI_INCLUDED_API_KEY,
    paid: process.env.AI_INCLUDED_API_KEY || AI_API_KEY,
  },
});

// Very small in-memory limiter (per user id). Enough to stop a runaway loop from
// burning model credits; use a shared store if you run several instances.
const hits = new Map();
function rateLimited(key) {
  const now = Date.now();
  const win = 60_000;
  const arr = (hits.get(key) || []).filter((t) => now - t < win);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) hits.clear(); // crude memory guard
  return arr.length > RATE_LIMIT_PER_MIN;
}

/* ------------------------------ the SSE chat ------------------------------ */

async function handleCompanyFileImport(res, cors, auth, profile, approval) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    ...cors,
  });
  const emit = (name, data) => {
    if (!res.destroyed) res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  const total = approval.companyBatches.length;
  const tool = 'run_sales_navigator_targeting';
  const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': keep-alive\n\n'); }, HEARTBEAT_MS);
  emit('tool.progress', { tool, status: 'running', label: TOOL_LABELS[tool], creates_list: true });
  let result;
  try {
    const args = JSON.parse(approvedToolArgs(tool, '{"generate_email":true}', approval));
    result = await runSalesNavigator(args, auth, profile, approval.companyBatches);
  } catch {
    // An unexpected error may occur after submission. Avoid offering a replay.
    result = { attempted: true };
  } finally {
    clearInterval(heartbeat);
  }
  const submitted = result.submitted ?? 0;
  emit('targeting.company_batches', { submitted, total, attempted: result.attempted === true,
    list_id: result.list_id ?? approval.listId, list_name: result.list_name ?? approval.name });
  emit('tool.progress', { tool, status: 'completed', creates_list: Boolean(submitted && result.list_id) });
  if (submitted && result.list_id) {
    emit('assistant.changed', {});
    for (const card of cardsForTool(tool, JSON.stringify(result))) emit('assistant.card', card);
  }
  if (!res.destroyed) res.end('data: [DONE]\n\n');
}

async function handleChat(req, res, cors) {
  // Authenticate before buffering a potentially large conversation.
  const caller = await authenticate(req, res, cors);
  if (!caller) return;
  const { auth, profile, accountId } = caller;
  let body;
  try {
    body = await readBody(req);
  } catch {
    return json(res, 413, { ok: false, errorKey: "payload_too_large" }, cors);
  }

  if (body.mode != null && body.mode !== 'chat' && body.mode !== 'import') {
    return json(res, 400, { ok: false, errorKey: 'invalid_mode' }, cors);
  }

  const provider = body.provider ?? 'openrouter';
  if (!MODEL_PROVIDERS.includes(provider)) {
    return json(res, 400, { ok: false, errorKey: 'invalid_provider' }, cors);
  }
  const selectedId = body.provider_key_id ?? body.openai_key_id ?? null;
  if (selectedId !== null && (!Number.isSafeInteger(selectedId) || selectedId <= 0)) {
    return json(res, 400, { ok: false, errorKey: provider === 'openai' ? 'invalid_openai_key_id' : 'invalid_provider_key_id' }, cors);
  }
  // A personal integration pays its own provider and is not subject to the
  // shared MagIA usage or topic policy. Ownership is verified below before any
  // provider call; account auth and mutation confirmations remain mandatory.
  const personalKey = provider !== 'openrouter' || selectedId !== null;
  const enforceUsageLimits = usageLimitsEnabled() && !personalKey;
  const maxRounds = enforceUsageLimits ? MAX_ROUNDS : Infinity;
  const callTimeoutMs = enforceUsageLimits ? CALL_TIMEOUT_MS : 0;

  if (enforceUsageLimits && rateLimited(String(accountId))) {
    return json(res, 429, { ok: false, errorKey: "rate_limited" }, cors);
  }

  // Accept ONLY user/assistant turns, projected to {role, content}: a client must
  // never be able to smuggle a system/tool turn and override the instructions.
  const allMessages = (Array.isArray(body.messages) ? body.messages : [])
    .filter(
      (m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string",
    )
    .map((m) => {
      const content = m.role === 'assistant' ? redactHiddenAuditText(m.content) : m.content;
      return { role: m.role, content: enforceUsageLimits ? content.slice(0, MAX_CONTENT) : content };
    });
  const importMode = body.mode === 'import' || allMessages.find(message => message.role === 'user')?.content.startsWith(IMPORT_CONTEXT_PREFIX);
  const clientMessages = enforceUsageLimits ? allMessages.slice(-MAX_MESSAGES) : allMessages;
  if (!clientMessages.length) return json(res, 400, { ok: false, errorKey: "empty" }, cors);
  if (clientMessages.at(-1).role !== 'user') return json(res, 400, { ok: false, errorKey: 'last_message_must_be_user' }, cors);
  // The current import UI has a separate review form. A typed "go" is not its
  // final confirmation; legacy clients without an explicit mode keep their
  // historical text approval for compatibility.
  let approval = importMode && (body.mode !== 'import' || body.import_approval != null)
    ? explicitImportApproval(allMessages, body.import_approval) : null;
  if (body.import_approval != null && !approval) {
    return json(res, 400, { ok: false, errorKey: 'invalid_import_approval' }, cors);
  }
  if (approval?.accountId && ['linkedin', 'sales_navigator'].includes(approval.criteria?.source)) {
    const { account } = await usableLinkedInAccount(auth, approval.accountId);
    if (!account) return json(res, 400, { ok: false, errorKey: 'linkedin_import_account_unavailable' }, cors);
    const salesAccount = account.is_sales_navigator_account === true;
    const salesSearch = approval.criteria.source === 'sales_navigator' ||
      (salesAccount && !ownConnectionsOnly(approval.criteria));
    if (salesSearch) {
      if (!salesAccount) return json(res, 400, { ok: false, errorKey: 'linkedin_import_account_unavailable' }, cors);
      // No right is checked here (2026-11-30): `accessSearchAI` is the AI
      // import's own switch in v4, not a Sales Navigator right, and it kept
      // account 3758 out. The Magileads API decides on the extraction.
      if (approval.criteria.source === 'linkedin') {
        const criteria = normalizeTargeting({ ...approval.criteria, source: 'sales_navigator' });
        if (!criteria.ready_to_launch) return json(res, 400, { ok: false, errorKey: 'invalid_import_approval' }, cors);
        approval = { ...approval, criteria };
      }
    }
  }
  if (approval?.companyBatches) return handleCompanyFileImport(res, cors, auth, profile, approval);
  if (approval?.criteria) {
    clientMessages.at(-1).content += `\n\nCritères confirmés dans le formulaire : ${JSON.stringify(approval.criteria)}. Utilise uniquement la source et les valeurs confirmées.`;
    if (approval.accountId) clientMessages.at(-1).content += `\nCompte LinkedIn choisi dans le formulaire : ID ${approval.accountId}.`;
  }

  // The user-facing tier maps to real model(s) HERE.
  // A regular user cannot bypass the included tier with a forged client body.
  const tier = profile.level === 'user' ? 'simple'
    : ["free", "simple", "complex", "custom"].includes(body.tier) ? body.tier : "simple";
  if (provider !== 'openrouter' && tier === 'free') {
    return json(res, 400, { ok: false, errorKey: 'paid_provider_has_no_free_tier' }, cors);
  }
  const included = profile.level === 'user' && provider === 'openrouter' && selectedId === null;
  const cappedIncluded = included && enforceUsageLimits;
  if (cappedIncluded && sharedPromptTooLarge(clientMessages)) {
    return json(res, 413, { ok: false, errorKey: 'shared_prompt_too_large' }, cors);
  }
  let candidates = resolveModels(provider, tier, body.model);
  let candidateKeys = null;
  let candidateTiers = null;
  let budgetFallback = false;
  // Why an included answer is on the free model, for the client to say so.
  let fallbackReason = null;
  let anthropicMaxTokens = null;
  if (included) {
    // Tests use the platform key instead of requiring the dedicated capped key.
    // OpenRouter still enforces limits configured on the selected key itself.
    const paidKey = enforceUsageLimits ? process.env.AI_INCLUDED_API_KEY || AI_API_KEY
      : AI_API_KEY || process.env.AI_INCLUDED_API_KEY;
    const freeKey = process.env.AI_API_KEY_FREE || AI_API_KEY || paidKey;
    // A misconfigured paid slug must never be used as the shared free fallback.
    const freeModels = resolveModels('openrouter', 'free').filter(model => model === 'openrouter/free' || model.endsWith(':free'));
    let paidAvailable = Boolean(paidKey);
    if (enforceUsageLimits) {
      // Cheapest refusal first: no request leaves for the store or OpenRouter
      // when the answer is already known.
      const spent = paidOriginAllowed(req.headers.origin) ? await dailyQuota.spent(accountId) : null;
      if (!paidOriginAllowed(req.headers.origin)) fallbackReason = 'white_label';
      else if (spent === null) fallbackReason = 'quota_unavailable';
      else if (spent >= dailyQuota.limit) fallbackReason = 'user_daily_budget';
      else if (!await checkIncludedBudget(paidKey)) fallbackReason = 'shared_budget';
      paidAvailable = fallbackReason === null;
    }
    budgetFallback = !paidAvailable;
    const paidModels = paidAvailable ? [resolveIncludedModel()] : [];
    candidates = [...paidModels, ...freeModels];
    candidateKeys = [...paidModels.map(() => paidKey), ...freeModels.map(() => freeKey)];
    candidateTiers = [...paidModels.map(() => 'simple'), ...freeModels.map(() => 'free')];
  }
  let providerKey = AI_API_KEY;
  if (provider !== 'openrouter' || selectedId !== null) {
    // Magileads remains the only credential store. Resolve the authenticated
    // account's integration afresh for every chat; never persist or cache it.
    const integrations = await listAiIntegrations(auth);
    if (!integrations.ok) return json(res, 502, { ok: false, errorKey: 'integration_unavailable' }, cors);
    const keys = integrations.integrations.filter(item => item.type === KEY_TYPE_FOR_PROVIDER[provider]);
    if (!keys.length) return json(res, 412, { ok: false, errorKey: 'provider_key_missing' }, cors);
    if (selectedId == null && keys.length > 1) {
      return json(res, 409, { ok: false, errorKey: provider === 'openai' ? 'openai_key_selection_required' : 'provider_key_selection_required' }, cors);
    }
    const selected = selectedId == null
      ? keys[0] : keys.find((item) => item.id === selectedId);
    if (!selected) return json(res, 412, { ok: false, errorKey: provider === 'openai' ? 'selected_openai_key_unavailable' : 'selected_provider_key_unavailable' }, cors);
    providerKey = selected.key;
    if (body.model != null) {
      const model = selectedModel(provider, body.model);
      if (!model) return json(res, 400, { ok: false, errorKey: 'invalid_custom_model' }, cors);
      try {
        const catalog = await listProviderModels(provider, providerKey);
        const available = catalog.find(item => item.id === model);
        if (!available) return json(res, 400, { ok: false, errorKey: 'model_not_available' }, cors);
        if (provider === 'anthropic') anthropicMaxTokens = available.maxTokens ?? null;
      } catch (error) {
        return json(res, 502, { ok: false, errorKey: error.message === 'provider_key_invalid' ? 'provider_key_invalid' : 'provider_models_unavailable' }, cors);
      }
      candidates = [model];
    } else if (provider !== 'openai') {
      return json(res, 409, { ok: false, errorKey: 'model_selection_required' }, cors);
    }
  } else if (!providerKey && !included) {
    return json(res, 503, { ok: false, errorKey: 'ai_not_configured' }, cors);
  }
  if (!candidates.length || (included && !candidateKeys?.some(Boolean))) {
    return json(res, tier === 'custom' ? 400 : 503,
      { ok: false, errorKey: tier === 'custom' ? 'invalid_custom_model' : 'ai_not_configured' }, cors);
  }
  // Charge the request's ceiling to the account before it runs; the finally
  // below swaps it for the real cost. A hold the store refuses means no paid
  // model at all: an unrecorded paid call is what this exists to prevent.
  let quotaHold = null;
  if (included && enforceUsageLimits && candidateTiers[0] === 'simple') {
    quotaHold = await dailyQuota.hold(accountId, INCLUDED_REQUEST_USD);
    if (!quotaHold) {
      const free = candidateTiers.map(candidateTier => candidateTier === 'free');
      candidates = candidates.filter((_, index) => free[index]);
      candidateKeys = candidateKeys.filter((_, index) => free[index]);
      candidateTiers = candidateTiers.filter((_, index) => free[index]);
      budgetFallback = true;
      fallbackReason = 'quota_unavailable';
      if (!candidates.length) return json(res, 503, { ok: false, errorKey: 'ai_not_configured' }, cors);
    }
  }

  // The site’s resolved brand is presentation metadata only. Account identity
  // and every API permission still come exclusively from the authenticated caller.
  const brandName = assistantBrandName(body.brand_name);
  const pageContext = /^\[(?:Screen context, not written by the user and not to be quoted|Screen context from the app, not written by the user)\]/.test(clientMessages.at(-1).content);
  const convo = [{ role: "system", content: buildSystemPrompt(profile, {
    mode: importMode ? 'import' : 'chat', pageContext, personalKey, formBasedImport: body.mode === 'import', brandName,
  }) },
    // The import UI's own confirmation. Without it, a typed "go" launches
    // nothing and the model points at the form; with it — the form's final
    // click, carried as `import_approval` — that same line told the model to
    // send the user back to the form, so it never called the run tool it had
    // just been given and the launch stopped at a reply.
    ...(body.mode === 'import' ? [{ role: 'system', content: approval
      ? `L’utilisateur vient de confirmer la cible dans le formulaire « Valider la cible » : c’est le clic final. Mets la cible à jour si besoin, puis lance la recherche avec l’outil ${approvedRunTool(approval) ?? 'run_* correspondant'}, sans redemander de confirmation ni renvoyer vers le formulaire.`
      : 'Cette interface utilise un formulaire de confirmation distinct après la proposition de cible. Un simple « go » écrit dans le chat ne lance rien : invite l’utilisateur à confirmer dans le formulaire « Valider la cible », à côté de la conversation. Seul le clic final autorise un outil run_*.' }] : []),
    ...clientMessages];
  // Next to the question, where a model reads it (see language.js) — before
  // it, so the conversation still ends on the user's message.
  // Reassert the current tenant next to the question in long conversations.
  // Do not rewrite history, tool data, documents or streamed output.
  if (brandName.toLowerCase() !== DEFAULT_BRAND.toLowerCase()) {
    convo.splice(convo.length - 1, 0, { role: 'system', content: brandIdentityInstruction(brandName) });
  }
  const language = languageInstruction(clientMessages.at(-1).content);
  if (language) convo.splice(convo.length - 1, 0, { role: 'system', content: language });
  if (cappedIncluded) convo[0].content += '\nIA INCLUSE : au plus trois campagnes en audit détaillé et douze appels d’outils par demande. Pour un audit global, demande de choisir une à trois campagnes ou de connecter une clé IA personnelle. Les listes et résumés globaux restent disponibles. Si le serveur bloque le volume, arrête les outils et invite à réduire le périmètre.';
  // A ledger, not a gate: it adds up what this request costs (the real
  // usage.cost, or the estimate when none comes back) for the account's daily
  // share, and never stops a request mid-answer. The share is checked when a
  // request starts; one that runs past it finishes, and the next one is free.
  const requestBudget = cappedIncluded ? new RequestBudget(Infinity) : null;
  const workload = cappedIncluded ? new IncludedWorkload() : null;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // don't let nginx buffer the stream
    ...cors,
  });

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const sendEvent = (event, obj) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
  const sendText = (text) => send({ choices: [{ delta: { content: text } }] });

  const ac = new AbortController();
  let closed = false;
  // Comments are ignored by SSE clients and keep idle proxy connections alive
  // while the provider reasons or a Magileads tool is running.
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (!closed) res.write(': keep-alive\n\n');
  }, HEARTBEAT_MS);
  res.on("close", () => {
    closed = true;
    clearInterval(heartbeat);
    ac.abort();
  });

  // Index du modèle candidat en cours : on n'avance QUE sur un échec récupérable,
  // et le modèle retenu est conservé pour les tours suivants de la conversation.
  let modelIdx = 0;
  let announcedModel = null;
  let produced = false; // texte OU appel d'outil -> sert a detecter un modele muet
  let failed = false;
  let launchAttempted = false;
  let targetingReady = false;
  const toolContext = { profile, importMode, enforceUsageLimits, copyAttempts: new Set(),
    // What the user wrote last, for the confirmations only they can give.
    lastUserMessage: clientMessages.at(-1).content,
    prmPage: readPrmPageContext(clientMessages.at(-1).content),
    targeting: importMode ? readImportTargeting(clientMessages) : null };

  /** Ouvre le flux upstream, en basculant sur le candidat suivant si besoin. */
  async function openUpstream(round, finalAnswer = false) {
    while (modelIdx < candidates.length) {
      const model = candidates[modelIdx];
      const timeout = callTimeoutMs > 0 ? setTimeout(() => ac.abort(), callTimeoutMs) : undefined;
      let upstream;
      try {
        const availableTools = !importMode
          ? AI_TOOLS.filter(tool => !IMPORT_ONLY_TOOLS.has(tool.function.name))
          : AI_TOOLS.filter(tool => IMPORT_READ_TOOLS.has(tool.function.name) ||
            (approval && targetingReady && !launchAttempted && IMPORT_RUN_TOOLS.has(tool.function.name) &&
              (!approvedRunTool(approval) || tool.function.name === approvedRunTool(approval))));
        const toolChoice = finalAnswer ? 'none' : importMode && round === 0
          ? { type: 'function', function: { name: 'update_targeting' } }
          : 'auto';
        const messages = convo;
        const maxTokens = enforceUsageLimits
          ? included ? 2_048 : undefined
          : provider === 'anthropic' ? anthropicMaxTokens : undefined;
        const maxPrice = cappedIncluded ? candidateTiers[modelIdx] === 'free' ? FREE_MAX_PRICE : INCLUDED_MAX_PRICE : undefined;
        const reservation = requestBudget?.reserve(messages, availableTools, maxTokens, maxPrice);
        if (requestBudget && !reservation) {
          // Only a runaway context gets here (see RequestBudget.reserve).
          clearTimeout(timeout);
          return { error: 'request_too_broad' };
        }
        const request = upstreamRequest(provider, candidateKeys?.[modelIdx] || providerKey, model, messages, ac.signal,
          { tools: availableTools, toolChoice, maxTokens, maxPrice });
        upstream = await fetch(request.url, request.options);
        if (upstream.ok && upstream.body) return { upstream, model, reservation, timeout };
      } catch {
        clearTimeout(timeout);
        return { error: "unreachable" };
      }
      clearTimeout(timeout);

      await upstream.body?.cancel().catch(() => undefined);
      // Provider errors can echo account metadata. Never log response bodies.
      console.error(`[ai] upstream ${provider} ${upstream.status} (${model})`);
      // Modèle disparu / saturé / payant : on tente le candidat suivant s'il y en a.
      if ((RETRIABLE_UPSTREAM.includes(upstream.status) || (included && [401, 403].includes(upstream.status))) && modelIdx + 1 < candidates.length) {
        modelIdx++;
        continue;
      }
      return { error: "upstream", status: upstream.status };
    }
    return { error: "no_model" };
  }

  async function readOpened(opened, onText) {
    try {
      const answer = await readModelStream(opened.upstream.body, onText, provider);
      requestBudget?.settle(opened.reservation, answer.usage);
      return answer;
    } finally { clearTimeout(opened.timeout); }
  }

  function fail(code) {
    failed = true;
    if (!closed) sendEvent('assistant.error', { code });
  }

  // The included AI's volume limit (twelve tool calls, three campaigns) ends
  // the TOOLS, not the answer: the round after it is a final answer from what
  // was found. It used to end on request_too_broad with nothing written —
  // "combien d'emails puis-je encore envoyer" spent its twelve calls and the
  // user got an error after twenty seconds.
  let volumeReached = false;
  // A model that ran tools and then stopped without a word (seen live on
  // "supprime ma liste …"): it gets one round that must write.
  let mustAnswer = false;
  // What has been written so far, to keep the text of two rounds apart.
  let written = '';

  try {
    // All assistant surfaces answer without a preliminary topic classifier.
    chatRounds: for (let round = 0; !closed && !failed; round++) {
      const finalAnswer = round >= maxRounds || volumeReached || mustAnswer;
      if (finalAnswer) convo.push({ role: 'system', content:
        'Termine maintenant par le résultat demandé à partir des données réellement obtenues. Aucun nouvel outil n’est autorisé. ' +
        (volumeReached ? 'La limite de volume de l’IA incluse est atteinte pour cette demande : si la réponse est partielle, dis-le en une phrase et propose de réduire le périmètre ou de connecter une clé IA personnelle. ' : '') +
        'Si l’analyse est incomplète, présente ce qui est établi et explique seulement la limite qui change réellement la conclusion, en langage métier. ' +
        'N’énumère pas les mesures absentes, les outils utilisés ou les étapes internes ; ne prétends pas avoir terminé les croisements non calculés et n’annonce pas de nouvelle recherche.' });
      let opened;
      let answer;
      for (;;) {
        opened = await openUpstream(round, finalAnswer);
        if (opened.error) break;

        // On annonce le modèle réellement utilisé (utile pour les paliers "free"
        // — où l'on peut avoir basculé — et "custom").
        if (announcedModel !== opened.model) {
          announcedModel = opened.model;
          sendEvent("model.info", { provider, tier: candidateTiers?.[modelIdx] || tier, model: opened.model,
            fallback: budgetFallback || modelIdx > 0,
            ...(budgetFallback || modelIdx > 0 ? { fallback_reason: fallbackReason ?? 'model_unavailable' } : {}) });
        }

        let wrote = false;
        try {
          answer = await readOpened(opened, (delta) => {
            // A round's first words after an earlier round's ("Je vérifie vos
            // expéditeurs." then "Oui — …") start a new paragraph instead of
            // running on: "expéditeurs.Oui".
            if (!wrote && written.trim() && !written.endsWith('\n')) {
              sendText('\n\n');
              written += '\n\n';
            }
            wrote = true;
            produced = true;
            written += delta;
            sendText(delta);
          });
          break;
        } catch (error) {
          // OpenRouter answers 200 and then streams the provider's failure —
          // the free Nemotron's "Service temporarily overloaded" (503) is the
          // usual one. Before a word was written that is a refused call like
          // any other, so the next candidate gets it; after, it is not.
          if (wrote || error?.message !== 'upstream_stream_error' || modelIdx + 1 >= candidates.length) throw error;
          console.error(`[ai] upstream ${provider} failed before any output (${opened.model}), trying the next model`);
          modelIdx++;
        }
      }
      if (opened.error) {
        if (!closed) {
          failed = true;
          sendEvent('assistant.error', {
            code: opened.error === 'request_too_broad' ? opened.error : provider !== 'openrouter' && [401, 403].includes(opened.status)
              ? 'provider_key_invalid'
              : provider === 'openai' && opened.status === 400 ? 'provider_request_rejected'
              : 'provider_unavailable',
          });
        }
        break;
      }

      const { assistantContent, reasoningContent, calls } = answer;
      // Enforce tool_choice=none ourselves if a provider ignores it.
      if (finalAnswer && (calls.length || !assistantContent.trim())) {
        fail('stream_failed');
        break;
      }
      if (importMode && round === 0 && !calls.some(call => call.name === 'update_targeting')) {
        failed = true;
        sendEvent('assistant.error', { code: 'targeting_update_missing' });
        break;
      }
      if (!calls.length) {
        // Silence after tools reads as a hang; one more round must write.
        if (!assistantContent.trim() && !written.trim() && round > 0 && !finalAnswer) {
          mustAnswer = true;
          continue;
        }
        break; // the model produced its final answer
      }
      produced = true;

      convo.push({
        role: "assistant",
        content: assistantContent || null,
        ...(provider === 'deepseek' && reasoningContent ? { reasoning_content: reasoningContent } : {}),
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.args || "{}" },
        })),
      });

      for (const c of calls) {
        if (closed) break;
        // Past the volume limit every remaining call is answered, unrun: each
        // tool call needs its tool message, and the next round writes.
        const limitError = volumeReached ? 'request_too_broad' : workload?.check(c.name, c.args);
        if (limitError) {
          volumeReached = true;
          convo.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify({ error: 'limite_de_volume_atteinte',
            note: 'Outil non exécuté : la limite de volume de l’IA incluse est atteinte. Réponds avec les données déjà obtenues.' }) });
          continue;
        }
        const createsList = createsListForTool(c.name, c.args);
        let result;
        const permitted = !importMode ? !IMPORT_ONLY_TOOLS.has(c.name)
          : IMPORT_READ_TOOLS.has(c.name) || (approval && targetingReady && IMPORT_RUN_TOOLS.has(c.name) && !launchAttempted &&
            (!approvedRunTool(approval) || c.name === approvedRunTool(approval)));
        if (!permitted) {
          result = JSON.stringify({ error: createsList
            ? !approval ? 'validation_explicitement_requise' : !targetingReady ? 'cible_incomplete' : 'lancement_deja_effectue'
            : 'outil_indisponible_pour_ce_mode' });
        } else {
          if (createsList) launchAttempted = true;
          const args = importMode && (createsList || c.name === 'update_targeting' || c.name === 'count_database_targeting')
            ? approvedToolArgs(c.name, c.args, approval) : c.args;
          if (args == null) {
            result = JSON.stringify({ error: 'arguments_de_lancement_invalides' });
          } else {
            if (c.name !== 'update_targeting') sendEvent('tool.progress', {
              tool: c.name, label: TOOL_LABELS[c.name] || c.name.replace(/_/g, ' '),
              status: 'running', creates_list: createsList,
            });
            result = await executeTool(c.name, args, auth, toolContext);
            let launched = false;
            try { launched = Boolean(JSON.parse(result).list_id); } catch { /* tool returned an error */ }
            if (c.name !== 'update_targeting') sendEvent('tool.progress', {
              tool: c.name, label: TOOL_LABELS[c.name] || c.name.replace(/_/g, ' '),
              status: 'completed', creates_list: createsList && launched,
            });
          }
        }

        if (importMode && c.name === 'update_targeting') {
          try {
            const criteria = JSON.parse(result);
            if (!criteria.error) {
              targetingReady = criteria.ready_to_launch === true;
              sendEvent('targeting.criteria', criteria);
            }
          } catch { /* invalid tool output is never sent as criteria */ }
        }
        if (importMode && c.name === 'count_database_targeting') {
          try {
            const preview = JSON.parse(result);
            if (Number.isSafeInteger(preview.count) && preview.count >= 0) {
              sendEvent('targeting.count', { count: preview.count, filters: preview.criteria_applied?.filters ?? [] });
            }
          } catch { /* failed previews cannot unlock validation */ }
        }

        // The clickable LinkedIn account card is built from the REAL tool result
        // here (server-side) — never from the model's text, so it cannot invent
        // accounts.
        if (c.name === "ask_linkedin_account") {
          try {
            const parsed = JSON.parse(result);
            if (Array.isArray(parsed.accounts) && parsed.accounts.length) {
              let salesNavigatorOnly = false;
              try { salesNavigatorOnly = JSON.parse(c.args || '{}').sales_navigator_only === true; } catch { /* invalid args */ }
              sendEvent("linkedin.accounts", { accounts: parsed.accounts, sales_navigator_only: salesNavigatorOnly });
            }
          } catch {
            /* ignore */
          }
        }
        if (changesData(c.name, result, c.args)) sendEvent("assistant.changed", {});
        for (const card of cardsForTool(c.name, result, c.args)) sendEvent("assistant.card", card);
        workload?.observe(c.name, result);
        convo.push({ role: "tool", tool_call_id: c.id, content: c.name === 'create_document' ? documentReceipt(result) : result });
      }
    }
    // Certains modèles (préversions "stealth"…) répondent 200 sans rien émettre :
    // on le dit au lieu de fermer un flux vide.
    if (!closed && !produced && !failed) {
      sendText(
        "_(Ce modèle n'a renvoyé aucune réponse. Essaie un autre modèle — certains modèles en préversion ne répondent pas.)_",
      );
    }
    if (!closed) res.write("data: [DONE]\n\n");
  } catch (err) {
    if (!closed) sendEvent("assistant.error", { code: "stream_failed" });
    console.error("[ai] stream error:", err?.name || "Error");
  } finally {
    clearInterval(heartbeat);
    if (!closed) res.end();
    // Free calls cost 0 in the ledger; a paid one without reported usage keeps
    // its conservative reservation.
    await dailyQuota.settle(quotaHold, requestBudget?.spent);
  }
}

/* --------------------------------- routing -------------------------------- */

async function handleProviders(req, res, cors) {
  const caller = await authenticate(req, res, cors);
  if (!caller) return;
  const integrations = await listAiIntegrations(caller.auth);
  if (!integrations.ok) return json(res, 502, { ok: false, errorKey: 'integration_unavailable' }, cors);
  const keys = Object.fromEntries(MODEL_PROVIDERS.map(provider => [provider,
    integrations.integrations.filter(item => item.type === KEY_TYPE_FOR_PROVIDER[provider])
      .map(({ id, name }) => ({ id, name }))]));
  return json(res, 200, {
    ok: true,
    openrouter_available: Boolean(AI_API_KEY),
    configured: Object.fromEntries(MODEL_PROVIDERS.filter(provider => provider !== 'openrouter').map(provider => [provider, keys[provider].length > 0])),
    openai_keys: keys.openai,
    keys,
  }, cors);
}

/**
 * How much of today's included-AI share this account has left, for the
 * assistant's "X % restant" meter. Not counted (`counted: false`) for anyone
 * the share does not apply to: administrators, and every account while the
 * test opt-out is on. `reason` says why the paid model is not available
 * whatever the share says: a white label's page, the shared key's $3 spent,
 * or a counter that cannot be read.
 */
async function handleUsage(req, res, cors) {
  const caller = await authenticate(req, res, cors);
  if (!caller) return;
  const { profile, accountId } = caller;
  if (profile.level !== 'user' || !usageLimitsEnabled()) return json(res, 200, { ok: true, counted: false }, cors);

  const tomorrow = new Date();
  tomorrow.setUTCHours(24, 0, 0, 0);
  const base = { ok: true, counted: true, limit_usd: dailyQuota.limit, resets_at: tomorrow.toISOString() };
  if (!paidOriginAllowed(req.headers.origin)) {
    return json(res, 200, { ...base, spent_usd: null, remaining_ratio: 0, reason: 'white_label' }, cors);
  }
  const spent = await dailyQuota.spent(accountId);
  if (spent === null) return json(res, 200, { ...base, spent_usd: null, remaining_ratio: null, reason: 'quota_unavailable' }, cors);
  const remainingRatio = Math.max(0, Math.min(1, (dailyQuota.limit - spent) / dailyQuota.limit));
  // The account's share means nothing once the key's $3 are gone.
  const paidKey = process.env.AI_INCLUDED_API_KEY || AI_API_KEY;
  const reason = remainingRatio === 0 ? 'user_daily_budget'
    : await checkIncludedBudget(paidKey) ? null : 'shared_budget';
  return json(res, 200, {
    ...base,
    spent_usd: Math.round(spent * 10_000) / 10_000,
    remaining_ratio: Math.round(remainingRatio * 1_000) / 1_000,
    reason,
  }, cors);
}

async function handleModels(req, res, cors, url) {
  const caller = await authenticate(req, res, cors);
  if (!caller) return;
  const provider = url.searchParams.get('provider');
  const id = Number(url.searchParams.get('key_id'));
  if (!MODEL_PROVIDERS.includes(provider) || !Number.isSafeInteger(id) || id <= 0) {
    return json(res, 400, { ok: false, errorKey: 'invalid_provider_key_id' }, cors);
  }
  const integrations = await listAiIntegrations(caller.auth);
  if (!integrations.ok) return json(res, 502, { ok: false, errorKey: 'integration_unavailable' }, cors);
  const selected = integrations.integrations.find(item => item.id === id && item.type === KEY_TYPE_FOR_PROVIDER[provider]);
  if (!selected) return json(res, 412, { ok: false, errorKey: 'selected_provider_key_unavailable' }, cors);
  try {
    return json(res, 200, { ok: true, provider, key_id: id, models: await listProviderModels(provider, selected.key) }, cors);
  } catch (error) {
    return json(res, error.message === 'provider_key_invalid' ? 422 : 502,
      { ok: false, errorKey: error.message === 'provider_key_invalid' ? 'provider_key_invalid' : 'provider_models_unavailable' }, cors);
  }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const cors = corsHeaders(origin);
  if (!cors) return json(res, 403, { ok: false, errorKey: "origin_not_allowed" });

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true, openrouter_available: Boolean(AI_API_KEY) }, cors);
  }

  if (req.method === "GET" && url.pathname === "/ai/meta") {
    const limited = usageLimitsEnabled();
    return json(
      res,
      200,
      {
        ok: true,
        usageLimitsEnabled: limited,
        executionLimits: { maxToolRounds: limited ? MAX_ROUNDS : null,
          modelCallTimeoutMs: limited ? CALL_TIMEOUT_MS : null, heartbeatMs: HEARTBEAT_MS,
          toolResultTruncationEnabled: limited },
        toolLabels: TOOL_LABELS,
        createsList: CREATES_LIST,
        // Paliers réellement disponibles (l'UI peut s'y adapter).
        tiers: {
          free: resolveModels('openrouter', "free").length > 0,
          simple: resolveModels('openrouter', "simple").length > 0,
          complex: resolveModels('openrouter', "complex").length > 0,
          custom: ALLOW_CUSTOM_MODEL,
        },
        freeCandidates: resolveModels('openrouter', "free").length,
        providers: MODEL_PROVIDERS,
      },
      cors,
    );
  }

  if (url.pathname === '/ai/providers' && req.method === 'GET') {
    return handleProviders(req, res, cors);
  }
  if (url.pathname === '/ai/models' && req.method === 'GET') {
    return handleModels(req, res, cors, url);
  }
  if (url.pathname === '/ai/admin/settings' && req.method === 'GET') return adminRoutes.getSettings(req, res, cors);
  if (url.pathname === '/ai/admin/settings' && req.method === 'PUT') return adminRoutes.putSettings(req, res, cors);
  if (url.pathname === '/ai/admin/catalog' && req.method === 'GET') return adminRoutes.getCatalog(req, res, cors);
  if (url.pathname === '/ai/admin/test-model' && req.method === 'POST') return adminRoutes.testModel(req, res, cors);
  if (url.pathname === '/ai/usage' && req.method === 'GET') {
    return handleUsage(req, res, cors);
  }

  if (req.method === "POST" && url.pathname === "/ai/chat") {
    return handleChat(req, res, cors);
  }

  return json(res, 404, { ok: false, errorKey: "not_found" }, cors);
});

server.listen(PORT, () => {
  console.log(`[ai-server] listening on http://localhost:${PORT}`);
  console.log(`[ai-server] tiers -> free=${resolveModels('openrouter', "free").length} candidat(s) | simple=${AI_MODEL || "(unset)"} | included=${resolveIncludedModel()} | complex=${AI_MODEL_COMPLEX || "(= simple)"} | custom=${ALLOW_CUSTOM_MODEL ? "autorise" : "desactive"}`);
  console.log(`[ai-server] settings -> ${settingsStore.shared ? 'Redis key ' + settingsKey() : 'this process only (set REDIS_URL to keep them)'}`);
  console.log(`[ai-server] included AI -> $${dailyQuota.limit}/account/day, counted ${quotaStore.shared ? 'in Redis' : 'in this process (set REDIS_URL to share it)'} | paid for ${includedOrigins().join(', ')}`);
  if (!AI_API_KEY) console.warn("[ai-server] NOTE: OpenRouter unavailable (AI_API_KEY not set)");
  if (!AI_MODEL) console.warn("[ai-server] NOTE: AI_MODEL non defini -> les paliers simple/complex sont indisponibles");
});
