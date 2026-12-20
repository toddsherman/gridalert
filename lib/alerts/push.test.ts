import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { before, beforeEach, describe, it, mock } from 'node:test';

class PreconditionFailed extends Error {}

let doc: { value: unknown; etag: string } | null;
let version: number;
let swapCalls: number;
/** Endpoints and the status their push service answers with. */
let answers: Record<string, number>;
/** Endpoints that fail locally before any HTTP response (statusCode === undefined). */
let localErrors: Record<string, Error>;
let payloads: string[];
let sendHook: ((endpoint: string) => Promise<void> | void) | null;
/** Runs once, just after the next read, to play another request landing in between. */
let meanwhile: (() => void) | null;

// The module mock captures these functions, so tests steer them through the variables above.
const store = {
  readDoc: async () => {
    const seen = doc ? structuredClone(doc) : null;
    const other = meanwhile;
    meanwhile = null;
    other?.();
    return seen;
  },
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

let push: typeof import('./push.ts');

before(async () => {
  mockModule('@vercel/blob', { BlobPreconditionFailedError: PreconditionFailed });
  mockModule('../store.ts', store);
  mockModule('web-push', {
    default: {
      setVapidDetails: () => {},
      sendNotification: async (sub: { endpoint: string }, text: string) => {
        await sendHook?.(sub.endpoint);
        payloads.push(text);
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
});

beforeEach(() => {
  doc = null;
  version = 0;
  swapCalls = 0;
  answers = {};
  localErrors = {};
  payloads = [];
  sendHook = null;
  meanwhile = null;
});

const sub = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'p', auth: 'a' } });
const endpoints = () => (doc?.value as Array<{ endpoint: string }>).map((s) => s.endpoint);
const message = { title: 'Unexplained blackout: Houston, TX', body: 'x', url: 'https://gridalert.test/#alerts' };

describe('who can sign up', () => {
  it('takes only the push services browsers really use', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QG', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(push.isPushEndpoint(ok), ok);
    for (const bad of ['http://fcm.googleapis.com/fcm/send/abc', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'https://169.254.169.254/', 'not a url']) assert.ok(!push.isPushEndpoint(bad), bad);
  });

  it('validates base64url p256dh and auth key formats and byte lengths', () => {
    const ecdh = crypto.createECDH('prime256v1');
    const validP256dh = ecdh.generateKeys().toString('base64url');
    const validAuth = crypto.randomBytes(16).toString('base64url');

    assert.ok(push.isValidP256dh(validP256dh));
    assert.ok(push.isValidP256dh(`${validP256dh}=`));
    assert.ok(push.isValidAuth(validAuth));
    assert.ok(push.isValidAuth(`${validAuth}==`));

    const wrongPrefix = Buffer.alloc(65, 1);
    wrongPrefix[0] = 0x02;
    for (const badP256dh of [
      '',
      'invalid-key-marker',
      Buffer.alloc(64, 4).toString('base64url'),
      Buffer.alloc(66, 4).toString('base64url'),
      wrongPrefix.toString('base64url'),
      validP256dh.replace('-', '+').replace('_', '/') + '!',
      `${validP256dh}==`,
    ]) {
      assert.ok(!push.isValidP256dh(badP256dh), badP256dh);
    }

    for (const badAuth of [
      '',
      'invalid-auth-marker',
      Buffer.alloc(15, 1).toString('base64url'),
      Buffer.alloc(17, 1).toString('base64url'),
      `${validAuth}=`,
      '!!!!'.repeat(6),
    ]) {
      assert.ok(!push.isValidAuth(badAuth), badAuth);
    }
  });

  it('keeps one entry per browser', async () => {
    await push.addSubscriber(sub(1));
    await push.addSubscriber(sub(1));
    await push.addSubscriber(sub(2));
    assert.deepEqual(endpoints(), [sub(1).endpoint, sub(2).endpoint]);
  });

  it('starts over instead of losing a sign-up that landed at the same moment', async () => {
    await push.addSubscriber(sub(1));
    meanwhile = () => {
      doc = { value: [...(doc!.value as unknown[]), sub(2)], etag: String(++version) };
    };
    await push.addSubscriber(sub(3));
    assert.deepEqual(endpoints(), [sub(1).endpoint, sub(2).endpoint, sub(3).endpoint]);
  });

  it('refuses sign-ups once the list is full without writing', async () => {
    doc = { value: Array.from({ length: push.MAX_SUBSCRIBERS }, (_, i) => sub(i)), etag: '0' };
    assert.equal(await push.addSubscriber(sub(-1)), false);
    assert.equal(swapCalls, 0);
    assert.equal((doc.value as unknown[]).length, push.MAX_SUBSCRIBERS);
  });

  it('skips writing when removing a browser that is not on the list', async () => {
    doc = { value: [sub(1)], etag: '0' };
    await push.removeSubscriber(sub(999).endpoint);
    assert.equal(swapCalls, 0);
    assert.deepEqual(endpoints(), [sub(1).endpoint]);
  });
});

describe('a test the reader asks for', () => {
  const message = { title: 'GridAlert test', body: 'x', url: 'https://example.com' };

  it('goes to that browser alone', async () => {
    await push.addSubscriber(sub(1));
    await push.addSubscriber(sub(2));
    assert.equal(await push.sendTest(sub(2), message), 'sent');
    assert.equal(payloads.length, 1);
    assert.equal((doc!.value as unknown[]).length, 2);
  });

  it('signs a browser up again if it had fallen off the list', async () => {
    assert.equal(await push.sendTest(sub(1), message), 'sent');
    assert.deepEqual(doc!.value, [sub(1)]);
  });

  it('drops a browser whose push service says it is gone, and says so', async () => {
    await push.addSubscriber(sub(1));
    answers[sub(1).endpoint] = 410;
    assert.equal(await push.sendTest(sub(1), message), 'gone');
    assert.deepEqual(doc!.value, []);
  });

  it('keeps the browser and reports a failure that might pass, including 400 and 403', async () => {
    await push.addSubscriber(sub(1));
    for (const status of [503, 403, 400]) {
      answers[sub(1).endpoint] = status;
      await assert.rejects(push.sendTest(sub(1), message), new RegExp(`HTTP ${status}`));
      assert.deepEqual(doc!.value, [sub(1)]);
    }
  });

  it('does not persist a new subscription when delivery fails locally or with an HTTP error', async () => {
    localErrors[sub(1).endpoint] = new Error('The subscription p256dh value should be 65 bytes long.');
    await assert.rejects(push.sendTest(sub(1), message), /p256dh value should be 65 bytes/);
    assert.equal(doc, null);
    assert.equal(swapCalls, 0);

    answers[sub(2).endpoint] = 503;
    await assert.rejects(push.sendTest(sub(2), message), /HTTP 503/);
    assert.equal(doc, null);
    assert.equal(swapCalls, 0);
  });

  it('returns full when a new subscription delivers but storage is at capacity', async () => {
    doc = { value: Array.from({ length: push.MAX_SUBSCRIBERS }, (_, i) => sub(i)), etag: '0' };
    assert.equal(await push.sendTest(sub(-1), message), 'full');
    assert.equal(swapCalls, 0);
  });
});

describe('sending an alert', () => {
  it('counts who it reached and drops browsers that are gone for good', async () => {
    doc = { value: [sub(1), sub(2), sub(3)], etag: '0' };
    answers = { [sub(2).endpoint]: 410 };
    assert.equal(await push.sendToSubscribers(message), 2);
    assert.deepEqual(endpoints(), [sub(1).endpoint, sub(3).endpoint]);
  });

  it('throws only when every one failed for a reason that might pass', async () => {
    doc = { value: [sub(1), sub(2)], etag: '0' };
    answers = { [sub(1).endpoint]: 503, [sub(2).endpoint]: 503 };
    await assert.rejects(push.sendToSubscribers(message), /all 2 browser deliveries failed/);
    answers = { [sub(1).endpoint]: 404, [sub(2).endpoint]: 404 };
    assert.equal(await push.sendToSubscribers(message), 0);
  });

  it('reaches nobody, without error, when nobody has signed up', async () => {
    assert.equal(await push.sendToSubscribers(message), 0);
  });

  it('shortens a long body to fit in a push message', async () => {
    doc = { value: [sub(1)], etag: '0' };
    await push.sendToSubscribers({ ...message, body: 'word '.repeat(500) });
    assert.ok(JSON.parse(payloads[0]).body.length <= 600);
  });

  it('does not prune subscribers on 403 or 400 errors so a VAPID issue cannot wipe the list', async () => {
    doc = { value: [sub(1), sub(2)], etag: '0' };
    answers = { [sub(1).endpoint]: 403, [sub(2).endpoint]: 400 };
    await assert.rejects(push.sendToSubscribers(message), /all 2 browser deliveries failed/);
    assert.deepEqual(endpoints(), [sub(1).endpoint, sub(2).endpoint]);
    assert.equal(swapCalls, 0);
  });

  it('prunes locally invalid key entries while keeping HTTP 400, 403, and transient network failures intact', async () => {
    doc = { value: [sub(1), sub(2), sub(3), sub(4), sub(5), sub(6)], etag: '0' };
    localErrors = {
      [sub(1).endpoint]: new Error('The subscription p256dh value should be 65 bytes long.'),
      [sub(2).endpoint]: new Error('The subscription auth key should be at least 16 bytes long'),
      [sub(3).endpoint]: Object.assign(new Error('Public key is not valid for specified curve'), { code: 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY' }),
      [sub(6).endpoint]: new Error('Socket timeout'),
    };
    answers = {
      [sub(4).endpoint]: 400,
      [sub(5).endpoint]: 403,
    };
    await assert.rejects(push.sendToSubscribers(message), /all 3 browser deliveries failed/);
    assert.deepEqual(endpoints(), [sub(4).endpoint, sub(5).endpoint, sub(6).endpoint]);
  });

  it('stops starting new deliveries once the deadline has passed', async () => {
    doc = { value: [sub(1), sub(2), sub(3)], etag: '0' };
    await assert.rejects(push.sendToSubscribers(message, Date.now() - 1), /all 3 browser deliveries failed/);
    assert.equal(payloads.length, 0);
  });

  it('returns those reached before the deadline expires mid-send without stalling', async () => {
    const subs = Array.from({ length: 60 }, (_, i) => sub(i));
    doc = { value: subs, etag: '0' };
    let sentCount = 0;
    const deadline = Date.now() + 30;
    sendHook = async () => {
      sentCount++;
      if (sentCount >= 5) await new Promise((r) => setTimeout(r, 40));
    };
    const reached = await push.sendToSubscribers(message, deadline);
    assert.ok(reached > 0 && reached < subs.length, `expected partial delivery before deadline, got ${reached}`);
  });
});
