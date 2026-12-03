/**
 * Minimal Magileads API client (plain JS, fetch-based — works on Bun and Node 18+).
 *
 * Every call takes the END USER's credentials (`auth`), so the assistant can only
 * ever read/act on the account of whoever is calling. Nothing here is global.
 *
 * `auth` = { accessToken } (Bearer JWT) OR { apiKey } (X-API-Key).
 */

export const API_BASE = (process.env.MAGILEADS_API_BASE || "https://app.api-magileads.net").replace(/\/+$/, "");

/**
 * Auth headers for one caller.
 *
 * We forward BOTH headers when the caller sent both, exactly as the front-end
 * does. That matters for account switching: the React app keeps
 * `Authorization: Bearer <main token>` and adds `X-API-Key: <switched token>`.
 * By passing both through, Magileads applies its own precedence and we act on
 * the same account the rest of the app does — instead of guessing here.
 */
function authHeaders(auth) {
  const h = {};
  if (auth?.accessToken) h.Authorization = `Bearer ${auth.accessToken}`;
  if (auth?.apiKey) h["X-API-Key"] = auth.apiKey;
  return h;
}

/**
 * One HTTP call. NEVER throws: a network failure returns { ok:false, status:0 }
 * so a blip can't crash the stream (same contract as the Next.js app).
 */
export async function request(path, { auth, method = "GET", body, headers } = {}) {
  if (method === "DELETE") return { ok: false, status: 403, errorKey: "deletion_disabled" };
  const multipart = body instanceof FormData;
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        ...(!multipart ? { "Content-Type": "application/json" } : {}),
        Accept: "application/json",
        ...authHeaders(auth),
        ...headers,
      },
      body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    return { ok: false, status: 0, data: null, errorKey: "network_error" };
  }

  let data = null;
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  const errorKey =
    !res.ok && data && typeof data === "object" ? data.state_message : undefined;
  return { ok: res.ok && data?.state !== false, status: res.status, data, errorKey: errorKey || (data?.state === false ? data.state_message : undefined) };
}

/** `options` is passed as a urlencoded JSON query param (Magileads convention). */
function optionsQuery(options) {
  if (!options || Object.keys(options).length === 0) return "";
  return `?options=${encodeURIComponent(JSON.stringify(options))}`;
}

/* ----------------------------- account / fields ---------------------------- */

export const getMe = (auth) => request("/users/me", { auth });
export const listDataFields = (auth) => request("/data-fields", { auth });

/** Read AI integrations for the authenticated account, without caching secrets. */
export async function listAiIntegrations(auth) {
  const response = await request("/external-api-keys", { auth });
  if (!response.ok) return { ok: false, status: response.status, errorKey: response.errorKey };
  const keys = response.data?.external_api_keys_list;
  if (!Array.isArray(keys)) return { ok: false, status: 502, errorKey: "invalid_external_keys_response" };
  const integrations = keys
    .filter((item) => ["openai", "claude", "gemini", "openrouter", "deepseek"].includes(item?.type) && Number.isSafeInteger(Number(item.id)) && Number(item.id) > 0 &&
      typeof item.api_key === "string" && item.api_key.trim())
    .map((item) => ({ id: Number(item.id), type: item.type, name: typeof item.name === "string" ? item.name.trim() : "", key: item.api_key.trim() }))
    .sort((left, right) => right.id - left.id);
  return { ok: true, integrations };
}

export async function listOpenAiIntegrations(auth) {
  const result = await listAiIntegrations(auth);
  return result.ok ? { ...result, integrations: result.integrations.filter(item => item.type === 'openai') } : result;
}

/* --------------------------------- LinkedIn -------------------------------- */

/**
 * May targeting jobs run through this LinkedIn account? Not one shared with the
 * user without its grant's targeting right (API, 2026-12-03): reading only
 * sends invitations and messages, a search is refused with
 * `linkedin_account_targeting_not_allowed`. Flat on a listing row, nested under
 * `permission` on a detail; an account that says nothing is the user's own.
 */
export function canLaunchTargeting(account) {
  const nested = account?.permission && typeof account.permission === "object"
    ? account.permission.targeting_permission : undefined;
  return (nested ?? account?.targeting_permission) !== false;
}

/** Magileads returns { linkedin_accounts_list }, some gateways a bare array. */
export async function listLinkedinAccounts(auth) {
  const r = await request("/integrations/linkedin", { auth });
  if (!r.ok) return r;
  const list = Array.isArray(r.data) ? r.data : r.data?.linkedin_accounts_list ?? [];
  return { ...r, data: { linkedin_accounts_list: list } };
}

export const searchLinkedinLocations = (auth, name) =>
  request("/targeting/linkedin/locations/search", { auth, method: "POST", body: { name } });

export const generatePeoplesSearchUrl = (auth, filters) =>
  request("/targeting/linkedin/generate-peoples-search-url", { auth, method: "POST", body: filters });

export const generateSalesNavSearchUrl = (auth, filters) =>
  request("/targeting/linkedin/generate-sales-navigator-peoples-search-url", {
    auth,
    method: "POST",
    body: filters,
  });

export const searchDatabaseLocations = (auth, name) =>
  request("/targeting/database/locations/search", { auth, method: "POST", body: { name } });
export const countDatabaseTargeting = (auth, filters) =>
  request("/targeting/database/count-preview", { auth, method: "POST", body: { filters } });
export const extractDatabaseTargeting = (auth, body) =>
  request("/targeting/database/extract", { auth, method: "POST", body });

/** Generic LinkedIn extraction (path = endpoint after /targeting/linkedin/). */
export const linkedinExtract = (auth, path, body) =>
  request(`/targeting/linkedin/${path}`, { auth, method: "POST", body });

/* ------------------------------- Google Maps ------------------------------- */

export const generateGoogleMapsUrls = (auth, body) =>
  request("/targeting/google/generate-maps-search-urls", { auth, method: "POST", body });

export const extractGoogleMaps = (auth, body) =>
  request("/targeting/google/extract-maps-search", { auth, method: "POST", body });

/* ----------------------------- lists & contacts ---------------------------- */

export const listContactListsPaginated = (auth, options, page = 1) =>
  request(`/contact-lists-paginated/page/${page}${optionsQuery(options)}`, { auth });

/**
 * TOUTES les listes en un seul appel (non paginé) avec leurs compteurs.
 * Indispensable pour répondre juste à « mes plus grandes listes » : l'endpoint
 * paginé ne trie que par nom/id, donc on ne verrait qu'une page sur N.
 * Mesuré ~5x plus rapide que /contact-lists-paginated.
 */
export const listContactListNames = (auth) => request("/contact-lists/names", { auth });

export const getContactListProfile = (auth, id) => request(`/contact-lists/${id}`, { auth });

export const listContactListContacts = (auth, id, options) =>
  request(`/contact-lists/${id}/contacts${optionsQuery(options)}`, { auth });

/**
 * Contacts across every list of the account ("Tous mes contacts"), filtered.
 * `options` travels in the BODY here, and the endpoint wants `filter` even
 * empty. `number_of_results` is the account-wide total — one call where a
 * count list by list took one per list (measured: 135,759 "Monsieur" of
 * 253,694 contacts on the test account).
 */
export const searchAllContacts = (auth, { page = 1, per_page = 1, filter } = {}) =>
  request("/contact-lists/contacts/search", {
    auth,
    method: "POST",
    body: { options: { page, per_page, filter: filter ?? { mode: "and", values: [] } } },
  });

export const searchContactListContacts = (auth, id, query, options) =>
  request(`/contact-lists/${id}/contacts/search${optionsQuery(options)}`, {
    auth,
    method: "POST",
    body: { query },
  });

/* -------------------------- campaigns & statistics ------------------------- */

export function listProgrammationsStats(auth, { page, query } = {}) {
  const qs = new URLSearchParams();
  if (page && page > 1) qs.set("page", String(page));
  if (query) qs.set("query", query);
  const q = qs.toString();
  return request(`/statistics/programmations${q ? `?${q}` : ""}`, { auth });
}

export const getProgrammationStats = (auth, id) => request(`/statistics/programmations/${id}`, { auth });
export const getWorkflow = (auth, workflowId) => request(`/workflows/${workflowId}`, { auth });

/* ------------------------------- PRM (CRM) --------------------------------- */

export const listPrmStatuses = (auth) => request("/prm/status", { auth });
export const listPrmCustomStatuses = (auth) => request("/prm/status/custom", { auth });
export const listPrmPipelines = (auth) => request('/prm/list', { auth });
export const listPrmContacts = (auth, options, userId) =>
  request(`${userId == null ? '/prm/contacts' : `/prm/contacts/user/${userId}`}${optionsQuery(options)}`, { auth });
export const getPrmContact = (auth, id) => request(`/prm/contact/${id}`, { auth });
export const listPrmNurturings = (auth) => request("/prm/nurturings", { auth });
