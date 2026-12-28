import { MICRO_APPS } from './issues';

export interface JourneyApp {
  id: string;
  name: string;
  /** False while the signed-in user's token does not grant the app. Those entries show greyed out and cannot be picked. */
  available: boolean;
  /** The micro apps (separately deployed parts) of this app. */
  microApps: string[];
}

/**
 * The apps (micro-app suites) Journey can show. Only Maple Market is open for now; the others are placeholders for the
 * apps other teams will bring, shown so people can see the switcher is there. Later `available` comes from the token.
 */
export const APPS: JourneyApp[] = [
  { id: 'maple-market', name: 'Maple Market', available: true, microApps: MICRO_APPS },
  { id: 'northwind-bank', name: 'Northwind Bank', available: false, microApps: [] },
  { id: 'contoso-health', name: 'Contoso Health', available: false, microApps: [] },
  { id: 'fabrikam-retail', name: 'Fabrikam Retail', available: false, microApps: [] },
];
export const DEFAULT_APP = APPS.find((a) => a.available)!.id;
