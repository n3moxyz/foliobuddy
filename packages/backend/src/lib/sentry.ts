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
    // Replaces the default fetch integration (same name) with one that skips them.
    integrations: [
      Sentry.nativeNodeFetchIntegration({ ignoreOutgoingRequests: isUnrecordedFetch }),
    ],
  });

  logger.info('Sentry initialized');
}

export { Sentry };
