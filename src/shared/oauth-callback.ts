/**
 * SPA routes that receive an OAuth code in their query string. The app clears that query and the
 * Worker serves these pages with `no-referrer`, so both must agree on the paths.
 */
export const OAUTH_CALLBACK_PATH_RE = /^\/(?:oauth|jira)\/callback\/?$/;
