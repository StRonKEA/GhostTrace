// GhostTrace - declarativeNetRequest ile istek-oncesi URL izleme parametresi ve gizlilik basligi kurallari.

import { getSettings } from '../storage.js';
import { logWarn, LogCategory } from '../logger.js';
import { GLOBAL_TRACKING_PARAMS, SITE_SPECIFIC_TRACKING_PARAMS } from '../tracking-params.js';

const TRACKING_RULE_GLOBAL_ID = 1001;
const TRACKING_RULE_SITE_SI_ID = 1002;
const PRIVACY_RULE_REFERER_ID = 1003;
const PRIVACY_RULE_GPC_ID = 1004;
const PRIVACY_RULE_BEACON_ID = 1005;
const MANAGED_RULE_IDS = [
  TRACKING_RULE_GLOBAL_ID,
  TRACKING_RULE_SITE_SI_ID,
  PRIVACY_RULE_REFERER_ID,
  PRIVACY_RULE_GPC_ID,
  PRIVACY_RULE_BEACON_ID
];
const HEADER_RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'other'
];

function buildTrackingRules() {
  const rules = [{
    id: TRACKING_RULE_GLOBAL_ID,
    priority: 1,
    action: {
      type: 'redirect',
      redirect: {
        transform: {
          queryTransform: { removeParams: [...GLOBAL_TRACKING_PARAMS] }
        }
      }
    },
    condition: {
      urlFilter: '|http',
      resourceTypes: ['main_frame', 'sub_frame']
    }
  }];

  const siRule = SITE_SPECIFIC_TRACKING_PARAMS[0];
  if (siRule) {
    rules.push({
      id: TRACKING_RULE_SITE_SI_ID,
      priority: 1,
      action: {
        type: 'redirect',
        redirect: {
          transform: {
            queryTransform: { removeParams: [...siRule.params] }
          }
        }
      },
      condition: {
        requestDomains: [...siRule.domains],
        resourceTypes: ['main_frame', 'sub_frame']
      }
    });
  }
  return rules;
}

function buildRefererRule() {
  return {
    id: PRIVACY_RULE_REFERER_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'referer', operation: 'remove' }]
    },
    condition: {
      urlFilter: '|http',
      domainType: 'thirdParty',
      resourceTypes: [...HEADER_RESOURCE_TYPES]
    }
  };
}

function buildGpcRule() {
  return {
    id: PRIVACY_RULE_GPC_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Sec-GPC', operation: 'set', value: '1' }]
    },
    condition: {
      urlFilter: '|http',
      resourceTypes: [...HEADER_RESOURCE_TYPES]
    }
  };
}

function buildBeaconRule() {
  return {
    id: PRIVACY_RULE_BEACON_ID,
    priority: 1,
    action: { type: 'block' },
    condition: {
      urlFilter: '|http',
      domainType: 'thirdParty',
      resourceTypes: ['ping']
    }
  };
}

let dnrChain = Promise.resolve();

async function runDnrSync({ strict = false } = {}) {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) {
    if (strict) throw new Error('DNR_API_UNAVAILABLE');
    return false;
  }

  try {
    const settings = await getSettings();
    const addRules = [];
    if (settings.enabled !== false) {
      if (settings.stripTrackingParams !== false) addRules.push(...buildTrackingRules());
      if (settings.stripThirdPartyReferer === true) addRules.push(buildRefererRule());
      if (settings.sendGpcHeader === true) addRules.push(buildGpcRule());
      if (settings.blockTrackingBeacons === true) addRules.push(buildBeaconRule());
    }
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: MANAGED_RULE_IDS,
      addRules
    });
    return true;
  } catch (err) {
    await logWarn(LogCategory.SYSTEM, `DNR kurallari guncellenemedi: ${err.message}`);
    if (strict) throw err;
    return false;
  }
}

export function syncTrackingParamRules(options) {
  const next = () => runDnrSync(options);
  dnrChain = dnrChain.then(next, next);
  return dnrChain;
}
