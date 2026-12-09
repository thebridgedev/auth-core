// @vitest-environment edge-runtime
//
// The revocation puller with Bridge's "the list changed" notices (TBP-1255), in an edge runtime: the puller itself runs
// there unchanged; only createBridgeServer decides not to hold a connection there (server/revocation-notices.test.ts).
import { defineRevocationNoticesSuite } from './revocation-notices-suite.js';

defineRevocationNoticesSuite('edge');
