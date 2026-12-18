import { describe, expect, it } from 'vitest';
import { signInMismatch, signsInOnHostedPage } from '../../sign-in-place.js';

const HOSTED = 'https://auth.bridge.test/sign-in/app-1/';
const inApp = { location: 'app', main: 'https://acme-demo.com', path: '/auth/login', emailLinks: 'app', url: 'https://acme-demo.com/auth/login', signedOutUrl: 'https://acme-demo.com/auth/login' } as const;
const onHosted = { location: 'hosted', main: 'https://acme-demo.com', path: '/auth/login', emailLinks: 'hosted', url: HOSTED, signedOutUrl: HOSTED } as const;
const pageOn = { page: true, programs: true, start: HOSTED } as const;
const pageOff = { page: false, programs: true, start: null } as const;

describe('the app\'s sign-in setting and the code disagree (TBP-1354)', () => {
  it('case 1: set to Bridge\'s pages, the hosted page off, the code shows the pages in the app', () => {
    expect(signInMismatch({ signIn: onHosted, hosted: pageOff }, { hosted: false })).toBe('hosted-page-off');
  });

  it('case 1 does not depend on the code: with `hosted` too, the hosted page is off', () => {
    expect(signInMismatch({ signIn: onHosted, hosted: pageOff }, { hosted: true })).toBe('hosted-page-off');
  });

  it('case 2: set to the app\'s own pages, the code sends people to the hosted page', () => {
    expect(signInMismatch({ signIn: inApp, hosted: pageOff }, { hosted: true })).toBe('code-uses-hosted');
    // Needs nothing from the server beyond the setting.
    expect(signInMismatch({ signIn: inApp }, { hosted: true })).toBe('code-uses-hosted');
  });

  it('says nothing when the setting and the code agree', () => {
    expect(signInMismatch({ signIn: onHosted, hosted: pageOn }, { hosted: false })).toBeNull();
    expect(signInMismatch({ signIn: inApp, hosted: pageOff }, { hosted: false })).toBeNull();
    expect(signInMismatch({ signIn: onHosted, hosted: pageOn }, { hosted: true })).toBeNull();
  });

  it('treats a missing hosted page answer (an older Bridge) as unknown: no message', () => {
    expect(signInMismatch({ signIn: onHosted }, { hosted: false })).toBeNull();
    expect(signInMismatch({ signIn: onHosted, hosted: { programs: true } as never }, { hosted: false })).toBeNull();
  });

  it('says nothing for an app from before the setting, or without options', () => {
    expect(signInMismatch({ hosted: pageOff }, { hosted: true })).toBeNull();
    expect(signInMismatch({}, { hosted: false })).toBeNull();
    expect(signInMismatch(null, { hosted: true })).toBeNull();
    expect(signInMismatch(undefined, { hosted: false })).toBeNull();
  });

  it('never changes where people are sent', () => {
    // Case 1 still answers "the hosted page", as before: the message replaces nothing in the routing.
    expect(signsInOnHostedPage({ signIn: onHosted, hosted: pageOff } as never)).toBe(true);
    expect(signsInOnHostedPage({ signIn: inApp, hosted: pageOff } as never)).toBe(false);
  });
});
