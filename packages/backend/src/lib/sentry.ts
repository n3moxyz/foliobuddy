import * as Sentry from '@sentry/node';
import { logger } from './logger.js';

// Hosts whose request URLs carry private data, which Sentry would otherwise copy
// onto fetch breadcrumbs and tracing spans:
// - an X search names every roster handle (X_NEWS_SOURCES) in its query string;
// - the IBKR Flex Web Service takes the user's Flex token in its query string.
//   The whole IBKR domain is excluded, so a Flex host change cannot leak a token.
// - Tiger's gateway takes its OAuth2 token in a header, not the URL. The Tiger domain is
//   excluded anyway, so broker calls stay out of Sentry and a future Tiger URL cannot leak.
const UNRECORDED_FETCH_HOSTS = new Set(['api.twitterapi.io']);
const UNRECORDED_FETCH_DOMAINS = ['interactivebrokers.com', 'tigerfintech.com'];

export function isUnrecordedFetch(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    return (
      UNRECORDED_FETCH_HOSTS.has(host) ||
      UNRECORDED_FETCH_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

// Incoming requests whose bodies carry secrets. Sentry copies request bodies onto
// error and transaction events by default, and a broker credential save sends the
// user's Flex token in its JSON body.
const PRIVATE_BODY_PATHS = ['/api/v1/brokers'];

/** Sentry passes the request target: a path, or a whole URL. */
export function isPrivateRequestBody(url: string): boolean {
  try {
    const path = new URL(url, 'http://localhost').pathname.toLowerCase();
    return PRIVATE_BODY_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  } catch {
    // Fail closed: keep no body for a target that does not parse.
    return true;
  }
}

export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;

  if (!dsn) {
    logger.info('Sentry DSN not configured — skipping initialization');
    return;
  }

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || 'development',
    tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
    // Each replaces the default integration of the same name.
    integrations: [
      Sentry.httpIntegration({ ignoreIncomingRequestBody: isPrivateRequestBody }),
      Sentry.nativeNodeFetchIntegration({ ignoreOutgoingRequests: isUnrecordedFetch }),
    ],
  });

  logger.info('Sentry initialized');
}

export { Sentry };
