export const PLUGIN_NAME = 'homebridge-daikin-altherma-cloud';
export const PLATFORM_NAME = 'DaikinAlthermaCloud';

/** Sous-dossier du stockage Homebridge où vivent les jetons, le certificat et le cache. */
export const STORAGE_DIR = 'daikin-altherma-cloud';

export const DEFAULT_IDP_URL = 'https://idp.onecta.daikineurope.com/v1/oidc';
export const DEFAULT_API_URL = 'https://api.onecta.daikineurope.com/v1';
export const OAUTH_SCOPE = 'openid onecta:basic.integration offline_access';

export const DEFAULT_POLL_MINUTES = 15;
export const MIN_POLL_MINUTES = 10;

/** Appels gardés de côté chaque jour pour que les commandes passent même si le quota s'épuise. */
export const QUOTA_RESERVE = 25;
/** Rythme de lecture quand on est entré dans la réserve. */
export const LOW_QUOTA_POLL_MS = 2 * 60 * 60_000;
