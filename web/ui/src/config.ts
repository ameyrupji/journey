import { MOCK_BASE } from './mock/fixtures';

export const USE_MOCK = import.meta.env.VITE_MOCK === '1';
export const QUERY_API_URL: string = USE_MOCK ? MOCK_BASE : (import.meta.env.VITE_QUERY_API_URL ?? 'http://localhost:8081');

/** The demo sign-in (the sample auth app, role auth): the Journey UI sends it a username and gets a token back. Real sign-in is the organisation's SSO. */
export const AUTH_URL: string = import.meta.env.VITE_AUTH_URL ?? '/auth';

/** Set when this build was published to AWS (scripts/deploy-ui.sh): a badge in the app says so, so a deployed copy is never taken for the dev server. */
export const DEPLOY_LABEL: string = import.meta.env.VITE_DEPLOY_LABEL ?? '';
/** What the badge says when hovered: where, and when it was built. */
export const DEPLOY_INFO: string = import.meta.env.VITE_DEPLOY_INFO ?? '';

/** Micro app whose visit without a conversion counts as an abandoned checkout. */
export const CHECKOUT_APP: string = import.meta.env.VITE_CHECKOUT_APP ?? 'checkout';
/** Apps shown as funnel steps, in order. A final "Converted" step is always added. */
