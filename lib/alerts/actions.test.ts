import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { before, beforeEach, describe, it, mock } from 'node:test';

class PreconditionFailed extends Error {}

let doc: { value: unknown; etag: string } | null;
let version: number;
let swapCalls: number;
let sendCalls: string[];
let answers: Record<string, number>;
let localErrors: Record<string, Error>;

const store = {
  readDoc: async () => (doc ? structuredClone(doc) : null),
  swapDoc: async (_path: string, value: unknown, etag: string | null) => {
    swapCalls++;
    if ((doc?.etag ?? null) !== etag) throw new PreconditionFailed();
    doc = { value: structuredClone(value), etag: String(++version) };
    return doc.etag;
  },
  PATHS: { push: 'push' },
};

const mockModule = (specifier: string, exports: Record<string, unknown>) => {
  const { default: defaultExport, ...namedExports } = exports;
  return mock.module(
    specifier,
    'default' in exports ? { defaultExport, namedExports } : { namedExports },
  );
};

let actions: typeof import('../../app/actions.ts');
let push: typeof import('./push.ts');

function validSubscription(n: number) {
  const ecdh = crypto.createECDH('prime256v1');
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/valid-${n}`,
    keys: {
      p256dh: ecdh.generateKeys().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };
}

before(async () => {
  mockModule('@vercel/blob', { BlobPreconditionFailedError: PreconditionFailed });
  mockModule('../store.ts', store);
  mockModule('web-push', {
    default: {
      setVapidDetails: () => {},
      sendNotification: async (sub: { endpoint: string }) => {
        sendCalls.push(sub.endpoint);
        if (localErrors[sub.endpoint]) throw localErrors[sub.endpoint];
        const status = answers[sub.endpoint] ?? 201;
        if (status >= 300) throw Object.assign(new Error(`HTTP ${status}`), { statusCode: status });
        return { statusCode: status };
      },
    },
  });
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'public';
  process.env.VAPID_PRIVATE_KEY = 'private';
  push = await import('./push.ts');
  actions = await import('../../app/actions.ts');
});

beforeEach(() => {
  doc = null;
  version = 0;
  swapCalls = 0;
  sendCalls = [];
  answers = {};
  localErrors = {};
});

describe('signUpAction', () => {
  it('rejects malformed p256dh and auth keys without calling web-push or writing storage', async () => {
    const valid = validSubscription(1);
    const badPrefix = Buffer.alloc(65, 1);
    badPrefix[0] = 0x02;

    const malformed = [
      { endpoint: valid.endpoint, keys: { p256dh: 'invalid-key-marker', auth: 'invalid-auth-marker' } },
      { endpoint: valid.endpoint, keys: { p256dh: badPrefix.toString('base64url'), auth: valid.keys.auth } },
      { endpoint: valid.endpoint, keys: { p256dh: valid.keys.p256dh, auth: Buffer.alloc(8, 1).toString('base64url') } },
    ];

    for (const sub of malformed) {
      const result = await actions.signUpAction(sub);
      assert.deepEqual(result, { error: "This browser's alert details weren't accepted." });
    }
    assert.equal(sendCalls.length, 0);
    assert.equal(swapCalls, 0);
    assert.equal(doc, null);
  });

  it('does not persist a subscription when welcome delivery fails with a local error or HTTP error', async () => {
    const sub1 = validSubscription(1);
    localErrors[sub1.endpoint] = Object.assign(new Error('Public key is not valid for specified curve'), {
      code: 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY',
    });
    const res1 = await actions.signUpAction(sub1);
    assert.deepEqual(res1, { error: "This browser's alert details weren't accepted." });

    const sub2 = validSubscription(2);
    answers[sub2.endpoint] = 503;
    const res2 = await actions.signUpAction(sub2);
    assert.deepEqual(res2, { error: "Couldn't turn on alerts right now. Try again in a minute." });

    const sub3 = validSubscription(3);
    answers[sub3.endpoint] = 410;
    const res3 = await actions.signUpAction(sub3);
    assert.deepEqual(res3, { error: "This browser's alert details weren't accepted." });

    assert.equal(swapCalls, 0);
    assert.equal(doc, null);
  });

  it('persists a valid subscription only after welcome delivery succeeds', async () => {
    const sub = validSubscription(1);
    const result = await actions.signUpAction(sub);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(sendCalls, [sub.endpoint]);
    assert.deepEqual(doc?.value, [sub]);
  });

  it('returns full when capacity is reached without storing past MAX_SUBSCRIBERS', async () => {
    doc = {
      value: Array.from({ length: push.MAX_SUBSCRIBERS }, (_, i) => ({
        endpoint: `https://fcm.googleapis.com/fcm/send/existing-${i}`,
        keys: { p256dh: 'p', auth: 'a' },
      })),
      etag: '0',
    };
    const sub = validSubscription(999);
    const result = await actions.signUpAction(sub);
    assert.deepEqual(result, { error: 'Sign-ups are full for now.' });
    assert.equal(swapCalls, 0);
  });
});

describe('testAction', () => {
  it('rejects malformed keys before touching web-push or storage', async () => {
    const result = await actions.testAction({
      endpoint: 'https://fcm.googleapis.com/fcm/send/dos-test-marker-001',
      keys: { p256dh: 'invalid-key-marker', auth: 'invalid-auth-marker' },
    });
    assert.deepEqual(result, { error: "This browser's alert details weren't accepted." });
    assert.equal(sendCalls.length, 0);
    assert.equal(swapCalls, 0);
    assert.equal(doc, null);
  });

  it('does not persist a new subscription when test delivery fails with 503', async () => {
    const sub = validSubscription(1);
    answers[sub.endpoint] = 503;
    const result = await actions.testAction(sub);
    assert.deepEqual(result, { error: "The test couldn't be sent. Try again in a minute." });
    assert.equal(swapCalls, 0);
    assert.equal(doc, null);
  });
});
