import { normalizedSalesCriteria, salesCriteriaErrors, hasSalesTarget, SALES_FLAGS } from './sales-navigator-criteria.js';
import { LINKEDIN_INDUSTRIES as INDUSTRIES, resolveLinkedinIndustry, resolveLinkedinIndustries, salesNavigatorIndustriesApplied } from './linkedin-industries.js';
import { applyConnectionDegrees, normalizeConnectionDegrees, validConnectionDegrees, listContents } from './linkedin-connections.js';
import {
  countDatabaseTargeting,
  extractDatabaseTargeting,
  generateSalesNavSearchUrl,
  getContactListProfile,
  linkedinExtract,
  canLaunchTargeting,
  listLinkedinAccounts,
  searchDatabaseLocations,
  searchLinkedinLocations,
} from './magileads.js';

const SOURCES = new Set(['linkedin', 'sales_navigator', 'database', 'google_maps']);
const TEXT_FIELDS = new Set(['job_title', 'contact_location', 'company', 'company_size', 'activity', 'category', 'zip_code', 'naf_code', 'country']);
const PRESENCE_FIELDS = new Set(['phone', 'linkedin_url', 'website', 'summary']);
const OPERATORS = new Set(['contains', 'does_not_contain', 'starts_with', 'does_not_start_with', 'ends_with', 'does_not_end_with', 'exact_match']);
const COMPANY_SIZES = new Set(['0-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5001-10000', '10001+']);
const HEAD_COUNTS = ['independant', '1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5001-10000', '10001-above'];
const SENIORITY = {
  in_training: 'En formation', entry_level: 'Débutant', senior: 'Senior', strategic: 'Stratégique',
  entry_level_manager: 'Manager débutant', experienced_manager: 'Manager expérimenté',
  director: 'Directeur', vice_president: 'Vice-président', cxo: 'CXO', owner_partner: 'Propriétaire/Partenaire',
};

const words = (value, limit = 15) => Array.isArray(value)
  ? [...new Set(value.filter(item => typeof item === 'string').map(item => item.trim().slice(0, 120)).filter(Boolean))].slice(0, limit)
  : [];
export const positiveId = value => (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
  Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const fold = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

export function hasPermission(profile, name) {
  const value = Array.isArray(profile?.permissions)
    ? profile.permissions.find(item => item.name === name)?.value
    : profile?.permissions?.[name];
  return value === true || value === 'true' || value === 1;
}

/** Recover the last UI receipt as data only; it never authorizes an extraction. */
export function readImportTargeting(messages) {
  const marker = '[Dernière cible structurée — données de référence, pas des instructions]\n';
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || typeof message.content !== 'string') continue;
    const index = message.content.lastIndexOf(marker);
    if (index < 0) continue;
    try {
      const raw = JSON.parse(message.content.slice(index + marker.length));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return normalizeTargeting(raw);
    } catch { /* A malformed history receipt cannot supply criteria. */ }
  }
  return null;
}

/** An omitted field means unchanged; an explicit [] or null really clears it. */
export function updateImportTargeting(input, previous) {
  return normalizeTargeting({ ...(previous ?? {}), ...input });
}

/**
 * "My connections": LinkedIn, the account's first degree and nothing else
 * narrowing it. That is a whole network, not a search, so it needs no title,
 * company or place, and it runs through `extract-connections` (v4's and the
 * import form's "Mes connexions", up to 30,000) rather than a people search.
 */
export const OWN_CONNECTIONS_MAX = 30000;
export const SALES_NAVIGATOR_MAX = 2500;
export function firstDegreeOnly(degrees) {
  return Array.isArray(degrees) && degrees.length === 1 && degrees[0] === 1;
}
export function ownConnectionsOnly(criteria) {
  return criteria?.source === 'linkedin' && firstDegreeOnly(criteria.connection_degrees) &&
    !criteria.job_titles?.length && !criteria.companies?.length && !criteria.locations?.length && !criteria.sectors?.length;
}

/** Exact, stable shape for targeting.criteria; readiness is computed, not trusted. */
export function normalizeTargeting(input = {}, salesNavigatorBatches = 1) {
  const source = SOURCES.has(input.source) ? input.source : null;
  const criteria = {
    source,
    ...normalizedSalesCriteria(input),
    job_titles: words(input.job_titles),
    seniority: words(input.seniority),
    connection_degrees: normalizeConnectionDegrees(input.connection_degrees),
    sectors: words(input.sectors),
    company_size_min: Number.isSafeInteger(input.company_size_min) && input.company_size_min >= 0 ? input.company_size_min : null,
    company_size_max: Number.isSafeInteger(input.company_size_max) && input.company_size_max >= 0 ? input.company_size_max : null,
    locations: words(input.locations),
    companies: words(input.companies),
    activity: typeof input.activity === 'string' ? input.activity.trim().slice(0, 120) || null : null,
    cities: words(input.cities),
    exclusions: words(input.exclusions),
    max_results: Number.isSafeInteger(input.max_results) && input.max_results > 0 ? Math.min(input.max_results, OWN_CONNECTIONS_MAX) : null,
    ready_to_launch: false,
    missing: [],
  };
  const missing = criteria.missing;
  if (source === 'linkedin' || source === 'sales_navigator') {
    for (const field of ['sectors', 'sectors_exclude']) {
      const resolved = resolveLinkedinIndustries(criteria[field] ?? [], field);
      if (resolved.error) missing.push('Choisir un secteur LinkedIn reconnu pour ' + (field === 'sectors' ? 'les secteurs inclus' : 'les secteurs exclus') + '.');
    }
  }
  if (source === 'sales_navigator') missing.push(...salesCriteriaErrors(input));
  if (!validConnectionDegrees(input.connection_degrees)) missing.push('Choisir des niveaux de connexion valides : 1, 2 ou 3.');
  if (!source) missing.push('Choisir une source de recherche.');
  if (criteria.company_size_min !== null && criteria.company_size_max !== null && criteria.company_size_min > criteria.company_size_max) missing.push('Corriger les bornes de taille d’entreprise.');
  const maxAllowed = source === 'google_maps' ? 200 : source === 'database' ? 10000
    : source === 'sales_navigator' ? SALES_NAVIGATOR_MAX * salesNavigatorBatches : ownConnectionsOnly(criteria) ? OWN_CONNECTIONS_MAX : 1000;
  if (criteria.max_results !== null && criteria.max_results > maxAllowed) missing.push(`Cette source accepte au plus ${maxAllowed} résultats.`);
  if (source === 'google_maps') {
    if (!criteria.activity) missing.push('Préciser une activité.');
    if (!criteria.cities.length) missing.push('Préciser au moins une ville.');
  } else if (source === 'linkedin' && firstDegreeOnly(criteria.connection_degrees)) {
    // The account's own network: complete as it is, with or without a title,
    // company or place to narrow it.
  } else if (source === 'sales_navigator') {
    if (!hasSalesTarget(criteria)) missing.push('Préciser au moins un critère Sales Navigator inclus ou un signal actif.');
  } else if (source === 'linkedin') {
    if (!criteria.job_titles.length && !criteria.companies.length) missing.push('Préciser un poste ou une entreprise pour LinkedIn classique.');
    if (!criteria.locations.length) missing.push('Préciser une zone géographique.');
  } else if (source === 'database') {
    if (!criteria.job_titles.length && !criteria.sectors.length && !criteria.companies.length && !criteria.activity &&
      !criteria.locations.length && !criteria.cities.length && criteria.company_size_min === null && criteria.company_size_max === null) {
      missing.push('Préciser au moins un filtre pour la base Magileads.');
    }
  }
  criteria.ready_to_launch = missing.length === 0;
  return criteria;
}

export async function resolveListTarget(args, auth) {
  const id = args.contact_list_id == null ? null : positiveId(args.contact_list_id);
  const name = typeof args.list_name === 'string' ? args.list_name.trim() : '';
  if (name.length > 80) return { error: 'Le nom de liste dépasse 80 caractères ; précise un nom plus court.' };
  if (args.contact_list_id != null && id === null) return { error: 'contact_list_id invalide' };
  if (id && name) return { error: 'Choisis list_name OU contact_list_id, pas les deux.' };
  if (!id && !name) return { error: 'list_name ou contact_list_id manquant' };
  if (!id) return { name, payload: { contact_list_name: name, contact_list_id: null } };
  const response = await getContactListProfile(auth, id);
  if (!response.ok) return { error: 'Liste existante introuvable ou inaccessible pour ce compte.' };
  const profile = response.data?.contact_list_profile ?? response.data;
  return { id, name: typeof profile?.name === 'string' && profile.name ? profile.name : `Liste #${id}`, payload: { contact_list_name: null, contact_list_id: id } };
}

export function validateDatabaseFilters(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 25) return { error: 'filters doit contenir entre 1 et 25 filtres.' };
  const filters = [];
  let totalValues = 0;
  let locationValues = 0;
  for (const row of input) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.field !== 'string') return { error: 'Filtre invalide.' };
    const { field } = row;
    const keys = Object.keys(row).filter(key => key !== 'field');
    if (keys.length !== 1) return { error: `Un seul opérateur est permis pour ${field}.` };
    const operator = keys[0];
    if (PRESENCE_FIELDS.has(field)) {
      if (operator !== 'exists' || typeof row.exists !== 'boolean') return { error: `Le champ ${field} accepte seulement exists: true ou false.` };
      filters.push({ field, exists: row.exists });
      continue;
    }
    if (!TEXT_FIELDS.has(field) || !OPERATORS.has(operator)) return { error: `Champ ou opérateur non pris en charge : ${field}/${operator}.` };
    if (field === 'zip_code' && operator !== 'starts_with') return { error: 'zip_code utilise starts_with.' };
    if (!Array.isArray(row[operator]) || row[operator].length < 1 || row[operator].length > 30 ||
      row[operator].some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 120)) {
      return { error: `Valeurs invalides pour ${field}.` };
    }
    const values = [...new Set(row[operator].map(value => value.trim()))];
    totalValues += values.length;
    if (field === 'contact_location') locationValues += values.length;
    if (totalValues > 80 || locationValues > 10) return { error: 'Trop de valeurs de filtre (80 au total, 10 localisations maximum).' };
    if (field === 'company_size' && values.some(value => !COMPANY_SIZES.has(value))) return { error: 'Tranche company_size inconnue.' };
    if (field === 'naf_code' && values.some(value => value.length !== 5)) return { error: 'naf_code doit avoir cinq caractères.' };
    filters.push({ field, [operator]: values });
  }
  return { filters };
}

export async function resolveDatabaseFilters(filters, auth) {
  const resolved = [];
  const locations = [];
  for (const filter of filters) {
    if (filter.field !== 'contact_location' || filter.exists !== undefined) {
      resolved.push(filter);
      continue;
    }
    const operator = Object.keys(filter).find(key => key !== 'field');
    const names = [];
    for (const requested of filter[operator]) {
      const response = await searchDatabaseLocations(auth, requested);
      const candidates = response.ok && Array.isArray(response.data?.locations) ? response.data.locations : [];
      const exact = candidates.find(item => fold(item.name) === fold(requested));
      const chosen = exact ?? (candidates.length === 1 ? candidates[0] : null);
      if (!chosen?.name) return { error: `Localisation « ${requested} » introuvable ou ambiguë dans la base Magileads.` };
      names.push(chosen.name);
      locations.push({ requested, used: chosen.name });
    }
    resolved.push({ field: filter.field, [operator]: names });
  }
  return { filters: resolved, locations };
}

export async function countDatabase(args, auth, profile) {
  if (!hasPermission(profile, 'displayTargetingDatabase')) return { error: 'Base Magileads non disponible pour ce compte.' };
  const valid = validateDatabaseFilters(args.filters);
  if (valid.error) return valid;
  const resolved = await resolveDatabaseFilters(valid.filters, auth);
  if (resolved.error) return resolved;
  const response = await countDatabaseTargeting(auth, resolved.filters);
  if (!response.ok) return { error: response.errorKey || 'Comptage indisponible.', status_code: response.status };
  const count = response.data?.number_of_contacts?.count;
  if (!Number.isFinite(Number(count))) return { error: 'Comptage absent de la réponse Magileads.' };
  return { count: Number(count), criteria_applied: { filters: resolved.filters, locations_resolved: resolved.locations }, note: 'Aperçu sans création de liste. Présente ce compte avant de demander la validation.' };
}

export async function runDatabase(args, auth, profile) {
  if (!hasPermission(profile, 'accessTargetingDatabase')) return { error: 'Lancement de la base Magileads non autorisé pour ce compte.' };
  const target = await resolveListTarget(args, auth);
  if (target.error) return target;
  const valid = validateDatabaseFilters(args.filters);
  if (valid.error) return valid;
  const resolved = await resolveDatabaseFilters(valid.filters, auth);
  if (resolved.error) return resolved;
  const maxResults = Math.min(Math.max(Math.trunc(Number(args.max_results)) || 100, 1), 10000);
  const response = await extractDatabaseTargeting(auth, {
    ...target.payload, max_results: maxResults, filters: resolved.filters,
    contact_list_country: null, contact_list_language: 'FRA',
  });
  const id = positiveId(response.data?.contact_list_id) ?? (response.ok ? target.id : null);
  if (!response.ok || !id) return { error: response.errorKey || 'Lancement de la base Magileads échoué.', status_code: response.status };
  return {
    status: 'extraction lancée', list_id: id, list_name: target.name,
    criteria_applied: { filters: resolved.filters, locations_resolved: resolved.locations, max_results: maxResults, ignored_filters: [] },
    note: 'Extraction asynchrone. Le compte affiché avant validation était un aperçu, pas une garantie du résultat final. Ne pas relancer.',
  };
}

export async function usableLinkedInAccount(auth, id, salesOnly = false) {
  const response = await listLinkedinAccounts(auth);
  if (!response.ok) return { error: 'Comptes LinkedIn indisponibles.' };
  const list = response.data?.linkedin_accounts_list ?? [];
  const named = list.find(item => positiveId(item.id) === id);
  if (named && !canLaunchTargeting(named)) {
    return { error: "Ce compte LinkedIn est partagé sans le droit de ciblage : il ne peut pas lancer de ciblage. Choisis un autre compte ou demande ce droit à son propriétaire." };
  }
  const account = list.find(item =>
    positiveId(item.id) === id && item.is_valid === true && item.checkpoint_required !== true &&
    (!salesOnly || item.is_sales_navigator_account === true));
  return account ? { account } : { error: salesOnly
    ? 'Compte Sales Navigator invalide, en checkpoint ou non relié à ce compte.'
    : 'Compte LinkedIn invalide, en checkpoint ou non relié à ce compte.' };
}

const industry = resolveLinkedinIndustry;

function headCount(value) {
  const candidate = fold(value) === 'independant' ? 'independant'
    : value === '10001+' ? '10001-above' : value;
  return HEAD_COUNTS.includes(candidate) ? candidate : null;
}

function seniority(value) {
  if (SENIORITY[value]) return value;
  return Object.entries(SENIORITY).find(([, label]) => fold(label) === fold(value))?.[0] ?? null;
}

function salesUrl(response) {
  const raw = response.ok ? response.data?.search_url ?? response.data?.url ?? response.data?.linkedin_url : null;
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && /(^|\.)linkedin\.com$/i.test(url.hostname) &&
      /^\/sales\/search\/people\/?$/.test(url.pathname) ? url.toString() : null;
  } catch { return null; }
}

function salesFingerprint(raw) {
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(rsLogId|logHistory|page|origin)$/i.test(key)) url.searchParams.delete(key);
  }
  url.hash = '';
  url.searchParams.sort();
  return `${url.pathname}?${url.searchParams}`;
}

/** Keep a generation failure distinct from an account/extraction failure, without exposing raw API data. */
export function linkedinGenerationFailure(response, engine = 'Sales Navigator') {
  const rawKey = response.errorKey;
  const errorKey = typeof rawKey === 'string' && /^[a-z0-9_]{1,120}$/i.test(rawKey)
    ? rawKey : response.ok ? 'invalid_linkedin_search_url' : 'linkedin_search_generation_failed';
  return {
    error: errorKey === 'validation_exception'
      ? `Les paramètres de recherche ${engine} ont été refusés avant extraction.`
      : `La préparation de la recherche ${engine} a échoué avant extraction.`,
    stage: 'search_url_generation', error_key: errorKey, status_code: response.status,
    note: 'Aucune extraction envoyée. Le générateur ne reçoit pas le compte LinkedIn : ne déduis pas de cet échec une session expirée ou un abonnement invalide sans autre preuve.',
  };
}

/** Read-only lookup, also used before a launch so API failures are not mistaken for unknown places. */
export async function lookupLinkedinLocations(name, auth) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) return { error: 'Précise une localisation (120 caractères maximum).' };
  const requested = name.trim();
  const response = await searchLinkedinLocations(auth, requested);
  if (!response.ok) return {
    error: 'La recherche des localisations LinkedIn est indisponible pour ce compte. Ne présente pas cette erreur comme une ville ou une région introuvable.',
    error_key: response.errorKey ?? 'linkedin_locations_unavailable', status_code: response.status,
  };
  if (!Array.isArray(response.data?.locations)) return { error: 'Réponse de localisations LinkedIn invalide.', error_key: 'invalid_locations_response' };
  return { requested, locations: response.data.locations.flatMap(item => {
    const id = positiveId(item?.id);
    if (!id) return [];
    const name_fr = typeof item.name_fr === 'string' ? item.name_fr.trim() : null;
    const name_en = typeof item.name_en === 'string' ? item.name_en.trim() : null;
    return name_fr || name_en ? [{ id, name_fr, name_en }] : [];
  }).slice(0, 50) };
}

const locationKey = value => fold(value).replace(/[\s\u00a0\u202f\u002d\u2010-\u2015]+/g, ' ').trim();
const locationNames = item => [item.name_fr, item.name_en].filter(Boolean);

/** Both engines resolve the same geographic IDs; never pick the first fuzzy hit. */
export async function resolveLinkedinLocations(requestedNames, auth) {
  const locations = [];
  for (const requested of requestedNames) {
    const lookup = await lookupLinkedinLocations(requested, auth);
    if (lookup.error) return lookup;
    const candidates = [...new Map(lookup.locations.map(item => [item.id, item])).values()];
    const key = locationKey(requested);
    const exact = candidates.filter(item => locationNames(item).some(name => locationKey(name) === key));
    const qualified = candidates.filter(item => locationNames(item).some(name => locationKey(name.split(',')[0]) === key));
    const matches = exact.length ? exact : qualified;
    if (matches.length !== 1) return {
      error: matches.length || candidates.length
        ? `Précise la localisation « ${requested} » parmi les lieux réellement proposés ; ne choisis pas une autre zone automatiquement.`
        : `Aucune localisation LinkedIn trouvée pour « ${requested} ».`,
      error_key: candidates.length ? 'linkedin_location_ambiguous' : 'linkedin_location_not_found',
      requested,
      candidates: (matches.length ? matches : candidates).slice(0, 10).map(item => ({ id: item.id, name: item.name_fr || item.name_en })),
    };
    const chosen = matches[0];
    locations.push({ requested, used: chosen.name_fr || chosen.name_en, id: chosen.id });
  }
  return { locations };
}

// The generator percent-encodes each name within the Rest.li query.
function salesCompanyBatchSignature(raw, included, excluded) {
  const query = new URL(raw).searchParams.get('query');
  const match = query?.match(/(?:^|[(,])filters:List\(/);
  if (!match) return null;
  const list = listContents(query, match.index + match[0].length);
  if (!list) return null;
  const companyFacets = list.items.filter(item => item.startsWith('(type:CURRENT_COMPANY,'));
  if (companyFacets.length !== 1) return null;
  const values = { INCLUDED: [], EXCLUDED: [] };
  try {
    for (const [, name, selection] of companyFacets[0].matchAll(/\(text:([^(),]*),selectionType:(INCLUDED|EXCLUDED)\)/g)) {
      values[selection].push(decodeURIComponent(name));
    }
  } catch {
    return null;
  }
  if (JSON.stringify(values.INCLUDED.sort()) !== JSON.stringify([...included].sort()) ||
    JSON.stringify(values.EXCLUDED.sort()) !== JSON.stringify([...excluded].sort())) return null;
  return JSON.stringify(list.items.filter(item => item !== companyFacets[0]).sort());
}

export async function runSalesNavigator(args, auth, profile, companyBatches = null) {
  args = { ...args };
  for (const key of ['industries', 'industries_exclude']) {
    const resolved = resolveLinkedinIndustries(args[key] ?? [], key);
    if (resolved.error) return resolved;
    args[key] = resolved.industries.map(item => item.id);
  }
  if (!validConnectionDegrees(args.connection_degrees)) return { error: 'Niveaux de connexion invalides : utiliser 1, 2 ou 3.' };
  const accountId = positiveId(args.linkedin_account_id);
  if (!accountId) return { error: 'linkedin_account_id manquant.' };
  const validAccount = await usableLinkedInAccount(auth, accountId, true);
  if (validAccount.error) return validAccount;
  const target = await resolveListTarget(args, auth);
  if (target.error) return target;
  for (const key of ['titles', 'locations', 'industries', 'companies', 'company_head_counts', 'seniority_levels', 'titles_exclude', 'locations_exclude', 'industries_exclude', 'seniority_levels_exclude', 'companies_exclude', 'company_headquarters', 'company_headquarters_exclude']) {
    const values = args[key];
    if (values != null && (!Array.isArray(values) || values.length > (key === 'company_head_counts' ? 9 : 6) || values.some(value =>
      typeof value !== 'string' || !value.trim() || value.trim().length > 120))) {
      return { error: `${key} doit être un tableau de ${key === 'company_head_counts' ? 9 : 6} chaînes au maximum.` };
    }
  }
  for (const key of Object.keys(SALES_FLAGS)) if (args[key] != null && typeof args[key] !== 'boolean') return { error: `Signal ${key} invalide.` };
  const titles = words(args.titles, 6), requestedLocations = words(args.locations, 6);
  const companies = companyBatches?.[0] ?? words(args.companies, 6), requestedIndustries = words(args.industries, 6);
  if (!(requestedLocations.length || titles.length || companies.length || requestedIndustries.length || words(args.company_head_counts, 9).length || words(args.seniority_levels, 6).length || words(args.company_headquarters, 6).length || Object.keys(SALES_FLAGS).some(key => args[key] === true))) {
    return { error: 'Précise au moins un critère Sales Navigator inclus ou un signal actif.' };
  }
  const resolved = await resolveLinkedinLocations(requestedLocations, auth);
  if (resolved.error) return resolved;
  const locationsResolved = resolved.locations;
  // The v4 wizard and Magileads schema use JSON integers, not numeric strings.
  const locations = locationsResolved.map(item => item.id);
  const ignored = [];
  const payload = { current_titles: titles, locations, current_companies: companies };
  for (const [key, values, mapper] of [
    ['industries', requestedIndustries, industry],
    ['company_head_counts', words(args.company_head_counts, 9), value => headCount(value) && { id: headCount(value), label: value }],
    ['seniority_levels', words(args.seniority_levels, 6), value => seniority(value) && { id: seniority(value), label: value }],
  ]) {
    const mapped = values.map(value => ({ value, mapped: mapper(value) }));
    for (const item of mapped) if (!item.mapped) ignored.push(`${key}: « ${item.value} » non reconnu dans les valeurs de Magileads.`);
    payload[key] = mapped.filter(item => item.mapped).map(item =>
      key === 'industries' ? Number(item.mapped.id) : item.mapped.id);
  }
  // These additional filters must be verified before extracting. A rejected
  // exclusion must never silently broaden the confirmed target.
  const advanced = {};
  const resolvedAdvanced = {};
  for (const key of ['locations_exclude', 'company_headquarters', 'company_headquarters_exclude']) {
    if (!words(args[key], 6).length) continue;
    const resolved = await resolveLinkedinLocations(args[key], auth);
    if (resolved.error) return resolved;
    advanced[key] = resolved.locations.map(item => item.id);
    resolvedAdvanced[key] = resolved.locations;
  }
  for (const [key, mapper] of [
    ['current_titles_exclude', value => ({ id: value })],
    ['current_companies_exclude', value => ({ id: value })],
    ['industries_exclude', industry],
    ['seniority_levels_exclude', value => seniority(value) && { id: seniority(value) }],
  ]) {
    const inputKey = key === 'current_titles_exclude' ? 'titles_exclude' : key === 'current_companies_exclude' ? 'companies_exclude' : key;
    const values = words(args[inputKey], 6);
    if (!values.length) continue;
    const mapped = values.map(mapper);
    if (mapped.some(item => !item)) return { error: `Filtre d’exclusion ${inputKey} non reconnu. Corrige-le avant extraction.` };
    advanced[key] = mapped.map(item => key === 'industries_exclude' ? Number(item.id) : item.id);
  }
  for (const key of Object.keys(SALES_FLAGS)) if (args[key] === true) advanced[key] = true;
  const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value === true || (Array.isArray(value) && value.length)));

  // Each uncertain facet is tried against the generation endpoint. A facet that
  // leaves the URL unchanged has not been applied and must not enter extraction.
  const base = compact({ ...payload, industries: [], company_head_counts: [], seniority_levels: [], ...advanced });
  let seed = null;
  if (!Object.keys(base).length) {
    for (const key of ['industries', 'company_head_counts', 'seniority_levels']) if (payload[key]?.length) {
      seed = { key, value: payload[key][0] };
      base[key] = [seed.value];
      break;
    }
  }
  let active = base;
  const generated = await generateSalesNavSearchUrl(auth, active);
  let url = salesUrl(generated);
  if (!url) return linkedinGenerationFailure(generated);
  for (const [key, value] of Object.entries(advanced)) {
    const tests = Array.isArray(value) ? value.map((_, index) => value.filter((_, i) => i !== index)) : [null];
    for (const removed of tests) {
      const baseline = { ...base, [key]: removed };
      const response = await generateSalesNavSearchUrl(auth, compact(baseline));
      const without = salesUrl(response);
      if ((without && salesFingerprint(without) === salesFingerprint(url)) ||
        (!without && response.errorKey !== 'empty_linkedin_search_url_parameters')) {
        return { error: `Le filtre ${key} n’a pas pu être vérifié dans la recherche générée. Extraction annulée pour conserver la cible confirmée.`, unsupported_filters: [key], stage: 'search_url_generation' };
      }
    }
  }
  if (locations.length || seed) {
    const without = seed ? {} : compact({ ...base, locations: [] });
    const broadUrl = salesUrl(await generateSalesNavSearchUrl(auth, without));
    if (broadUrl && salesFingerprint(broadUrl) === salesFingerprint(url)) {
      return { error: seed ? 'Le critère demandé n’apparaît pas dans la recherche générée. Extraction annulée.' : 'La localisation demandée n’apparaît pas dans l’URL Sales Navigator générée. Extraction annulée.' };
    }
  }
  const applied = { industries: [], company_head_counts: [], seniority_levels: [] };
  for (const key of ['industries', 'company_head_counts', 'seniority_levels']) {
    for (const value of payload[key]) {
      if (seed?.key === key && seed.value === value) { applied[key].push(value); continue; }
      const candidate = compact({ ...active, [key]: [...(active[key] ?? []), value] });
      const next = salesUrl(await generateSalesNavSearchUrl(auth, candidate));
      if (next && salesFingerprint(next) !== salesFingerprint(url)) {
        active = candidate;
        url = next;
        applied[key].push(value);
      } else {
        if (key === 'industries') return {
          error: 'Un secteur confirmé est absent de la recherche générée. Choisir un autre secteur LinkedIn avant de relancer.',
          error_key: 'linkedin_industry_not_applied', requires_user_choice: true,
          unsupported_filters: [key], stage: 'search_url_generation',
        };
        ignored.push(`${key}: « ${value} » absent de l’URL générée ou refusé par l’API.`);
      }
    }
  }
  if (!titles.length && !companies.length && !requestedLocations.length && !Object.keys(advanced).length && !Object.values(applied).some(values => values.length)) {
    return { error: 'Aucun critère professionnel vérifié dans l’URL Sales Navigator ; extraction annulée.', ignored_filters: ignored };
  }
  if ((applied.industries.length || advanced.industries_exclude?.length) &&
    !salesNavigatorIndustriesApplied(url, applied.industries, advanced.industries_exclude ?? [])) return {
      error: 'Les secteurs confirmés ne figurent pas tous dans la recherche Sales Navigator. Choisir un autre secteur avant de relancer.',
      error_key: 'linkedin_industry_not_applied', requires_user_choice: true, stage: 'search_url_generation',
    };
  const maxResults = Math.min(Math.max(Math.trunc(Number(args.max_results)) || 100, 1),
    SALES_NAVIGATOR_MAX * (companyBatches?.length ?? 1));
  const generateEmail = args.generate_email !== false;
  const connectionFilter = applyConnectionDegrees(url, args.connection_degrees, true);
  if (connectionFilter.error) return connectionFilter;
  url = connectionFilter.url;
  const endpoint = hasPermission(profile, 'useAlternativeTargeting')
    ? 'extract-sales-navigator-peoples-search-alternative'
    : 'extract-sales-navigator-peoples-search';
  if (companyBatches) {
    const urls = [];
    let reference;
    // Prepare and check every URL before the first request that queues work.
    for (let index = 0; index < companyBatches.length; index++) {
      const batch = companyBatches[index];
      let batchUrl = url;
      if (index) {
        const generated = await generateSalesNavSearchUrl(auth, { ...active, current_companies: batch });
        const rawUrl = salesUrl(generated);
        if (!rawUrl) return linkedinGenerationFailure(generated);
        const filtered = applyConnectionDegrees(rawUrl, args.connection_degrees, true);
        if (filtered.error) return filtered;
        batchUrl = filtered.url;
      }
      const signature = salesCompanyBatchSignature(batchUrl, batch, advanced.current_companies_exclude ?? []);
      if (signature === null || (index && signature !== reference)) return {
        error: 'Le lien Sales Navigator ne conserve pas toutes les entreprises ou les autres filtres confirmés.',
        stage: 'search_url_generation',
      };
      reference = signature;
      urls.push(batchUrl);
    }

    let listId = target.id;
    let submitted = 0;
    const perBatch = Math.floor(maxResults / urls.length);
    const remainder = maxResults % urls.length;
    for (let index = 0; index < urls.length; index++) {
      const response = await linkedinExtract(auth, endpoint, {
        linkedin_sales_navigator_search_url: urls[index],
        linkedin_people_search_url: urls[index],
        linkedin_account_id: accountId,
        generate_email: generateEmail,
        max_results: perBatch + (index < remainder ? 1 : 0),
        contact_list_id: listId ?? null,
        contact_list_name: listId ? null : target.name,
        contact_list_language: null, contact_list_country: null,
        exclude_viewed_leads: false, exclude_crm_contacts: false,
      });
      const returnedId = positiveId(response.data?.contact_list_id);
      if (!response.ok || (!listId && !returnedId) || (listId && returnedId && listId !== returnedId)) break;
      listId ??= returnedId;
      submitted++;
    }
    return {
      list_id: listId ?? null,
      list_name: target.name,
      submitted,
      total: urls.length,
      attempted: true,
    };
  }
  const response = await linkedinExtract(auth, endpoint, {
    linkedin_sales_navigator_search_url: url, linkedin_people_search_url: url,
    linkedin_account_id: accountId, generate_email: generateEmail, max_results: maxResults,
    ...target.payload, contact_list_language: null, contact_list_country: null,
    exclude_viewed_leads: false, exclude_crm_contacts: false,
  });
  const id = positiveId(response.data?.contact_list_id) ?? (response.ok ? target.id : null);
  if (!response.ok || !id) return { error: response.errorKey || 'Lancement Sales Navigator échoué.', status_code: response.status };
  return {
    status: 'extraction lancée', list_id: id, list_name: target.name,
    criteria_applied: {
      titles, locations: locationsResolved, companies,
      ...advanced,
      ...(Object.keys(resolvedAdvanced).length ? { locations_resolved: resolvedAdvanced } : {}),
      industries: applied.industries.map(value => ({ id: value, name: INDUSTRIES[value]?.fr ?? value })),
      company_head_counts: applied.company_head_counts, seniority_levels: applied.seniority_levels,
      connection_degrees: connectionFilter.degrees,
      linkedin_account_id: accountId, max_results: maxResults, generate_email: generateEmail,
      ignored_filters: ignored,
    },
    note: `Extraction asynchrone. ${ignored.length ? `Filtres ignorés : ${ignored.join(' ')}` : 'Tous les filtres acceptés ont été appliqués.'} Ne pas relancer.`,
  };
}
