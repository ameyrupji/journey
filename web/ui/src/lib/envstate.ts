/** The environment picks as the address part the API reads (`checkout:staging,shell:production`), kept here so the API client can add it to a call. */
let current = '';
export const envParam = (): string => current;
export const setEnvParam = (v: string): void => {
  current = v;
};

/** The calls the picks narrow: everything computed from the events. Settings, configuration and single sessions are not. */
export const ENV_PATHS = /^\/v1\/(overview|pages|heatmap|issues|performance|feedback|releases|app-releases)(\/|\?|$)/;
