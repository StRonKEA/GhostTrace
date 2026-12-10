// GhostTrace - URL izleme parametreleri ve alan adina ozel kurallar.

export const TRACKING_PARAM_PREFIXES = Object.freeze(['utm_', 'ga_', 'pk_', 'mtm_']);

export const GLOBAL_TRACKING_PARAMS = Object.freeze([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  'ga_source', 'ga_medium', 'ga_term', 'ga_content', 'ga_campaign',
  'pk_campaign', 'pk_kwd', 'pk_source', 'pk_medium', 'pk_content',
  'mtm_campaign', 'mtm_kwd', 'mtm_source', 'mtm_medium', 'mtm_content',
  'fbclid', 'gclid', 'gbraid', 'wbraid', 'gad_source', 'dclid', 'msclkid',
  'yclid', 'ttclid', 'twclid', 'li_fat_id', 'mc_eid', 'mc_cid',
  'igshid', 'igsh', '_hsenc', '_hsmi', 'mkt_tok', 'epik', 'vero_id',
  'oly_enc_id', 'oly_anon_id', '_gl', '_ga', 'ref_src', 'ref_url', 'spm', 'zanpid'
]);

const GLOBAL_SET = new Set(GLOBAL_TRACKING_PARAMS);

export const SITE_SPECIFIC_TRACKING_PARAMS = Object.freeze([
  Object.freeze({
    domains: Object.freeze(['youtube.com', 'youtu.be', 'spotify.com']),
    params: Object.freeze(['si'])
  })
]);

function matchesDomainList(hostname, domains) {
  const clean = String(hostname || '').toLowerCase();
  if (!clean) return false;
  return domains.some(d => clean === d || clean.endsWith(`.${d}`));
}

/** Verilen sorgu anahtarinin bu host icin izleme parametresi olup olmadigini soyler. */
export function isTrackingParamForHost(paramKey, hostname = '') {
  const key = String(paramKey || '').toLowerCase();
  if (!key) return false;
  if (TRACKING_PARAM_PREFIXES.some(prefix => key.startsWith(prefix))) return true;
  if (GLOBAL_SET.has(key)) return true;
  for (const rule of SITE_SPECIFIC_TRACKING_PARAMS) {
    if (rule.params.includes(key) && matchesDomainList(hostname, rule.domains)) return true;
  }
  return false;
}
