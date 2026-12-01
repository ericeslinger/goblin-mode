import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_OIDC_ISSUERS,
  type KeyLookup,
  googleKeys,
  verifyGoogleIdentity,
  verifyIdToken,
} from './id-token';

const PROJECT = 'demo-project';
const AUD = 'https://notes.example/api/note-key/for';
const NOW = Date.parse('2026-11-30T12:00:00Z');
const S = NOW / 1000;
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

let pair: CryptoKeyPair;
let other: CryptoKeyPair;
let jwk: JsonWebKey;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const part = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

async function signJwt(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'RS256', kid: 'k1', typ: 'JWT' },
  signingKey: CryptoKey = pair.privateKey,
): Promise<string> {
  const head = part(header);
  const body = part(claims);
  const sig = await crypto.subtle.sign(
    RS256,
    signingKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

const lookup: KeyLookup = async (kid) => (kid === 'k1' ? pair.publicKey : undefined);

beforeAll(async () => {
  const gen = () =>
    crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
  [pair, other] = (await Promise.all([gen(), gen()])) as [CryptoKeyPair, CryptoKeyPair];
  jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
});

describe('verifyIdToken', () => {
  const validClaims = () => ({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    auth_time: S - 600,
    iat: S - 60,
    exp: S + 3000,
    sub: 'user-123',
  });

  it('accepts a valid Firebase ID token and returns its uid', async () => {
    const t = await signJwt(validClaims());
    expect(await verifyIdToken(t, PROJECT, lookup, NOW)).toBe('user-123');
  });

  it('rejects empty projectId, malformed JWTs, non-RS256 alg, and missing kid', async () => {
    const t = await signJwt(validClaims());
    expect(await verifyIdToken(t, '', lookup, NOW)).toBeUndefined();
    expect(await verifyIdToken('not.a.valid.jwt', PROJECT, lookup, NOW)).toBeUndefined();
    expect(await verifyIdToken('!!!.@@@.###', PROJECT, lookup, NOW)).toBeUndefined();
    const hs = await signJwt(validClaims(), { alg: 'HS256', kid: 'k1' });
    expect(await verifyIdToken(hs, PROJECT, lookup, NOW)).toBeUndefined();
    const noKid = await signJwt(validClaims(), { alg: 'RS256' });
    expect(await verifyIdToken(noKid, PROJECT, lookup, NOW)).toBeUndefined();
  });

  it('rejects wrong iss/aud, expired exp, future iat/auth_time beyond skew, and bad sub', async () => {
    const cases: Record<string, unknown>[] = [
      { ...validClaims(), iss: 'https://securetoken.google.com/other' },
      { ...validClaims(), aud: 'other' },
      { ...validClaims(), exp: S },
      { ...validClaims(), iat: S + 301 },
      { ...validClaims(), auth_time: S + 301 },
      { ...validClaims(), sub: '' },
      { ...validClaims(), sub: 'x'.repeat(129) },
    ];
    for (const c of cases) {
      const t = await signJwt(c);
      expect(await verifyIdToken(t, PROJECT, lookup, NOW)).toBeUndefined();
    }
  });

  it('allows clock skew up to 300s on iat and auth_time', async () => {
    const t = await signJwt({ ...validClaims(), iat: S + 300, auth_time: S + 300 });
    expect(await verifyIdToken(t, PROJECT, lookup, NOW)).toBe('user-123');
  });

  it('rejects unknown kid and wrong signing key', async () => {
    const unknownKid = await signJwt(validClaims(), { alg: 'RS256', kid: 'k2' });
    expect(await verifyIdToken(unknownKid, PROJECT, lookup, NOW)).toBeUndefined();
    const wrongKey = await signJwt(validClaims(), { alg: 'RS256', kid: 'k1' }, other.privateKey);
    expect(await verifyIdToken(wrongKey, PROJECT, lookup, NOW)).toBeUndefined();
  });
});

describe('verifyGoogleIdentity', () => {
  const validClaims = () => ({
    iss: GOOGLE_OIDC_ISSUERS[0],
    aud: AUD,
    iat: S - 30,
    exp: S + 3570,
    email: 'Runner@Demo.iam.gserviceaccount.com',
    email_verified: true,
  });

  it('accepts both Google OIDC issuer spellings and lowercases email', async () => {
    for (const iss of GOOGLE_OIDC_ISSUERS) {
      const t = await signJwt({ ...validClaims(), iss });
      expect(await verifyGoogleIdentity(t, AUD, lookup, NOW)).toBe(
        'runner@demo.iam.gserviceaccount.com',
      );
    }
  });

  it('rejects bad audience, unverified email, excessive lifetime, and unknown issuer', async () => {
    const cases: Record<string, unknown>[] = [
      { ...validClaims(), iss: 'https://evil.example' },
      { ...validClaims(), aud: 'https://other.example' },
      { ...validClaims(), email_verified: false },
      { ...validClaims(), email: '' },
      { ...validClaims(), exp: S + 4000, iat: S - 30 },
    ];
    for (const c of cases) {
      const t = await signJwt(c);
      expect(await verifyGoogleIdentity(t, AUD, lookup, NOW)).toBeUndefined();
    }
    expect(
      await verifyGoogleIdentity(await signJwt(validClaims()), '', lookup, NOW),
    ).toBeUndefined();
  });
});

describe('googleKeys', () => {
  it('caches keys for Cache-Control max-age and rate-limits unknown-kid refetches', async () => {
    let now = NOW;
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'k1' }] }), {
          headers: { 'cache-control': 'public, max-age=120' },
        }),
    );
    const keys = googleKeys(fetchMock as unknown as typeof fetch, () => now);

    expect(await keys('k1')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Within max-age: cached hit does not refetch.
    now += 30_000;
    expect(await keys('k1')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unknown kid within 60s of last fetch: does not refetch yet.
    expect(await keys('k2')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unknown kid after >60s: refetches once.
    now += 40_000;
    expect(await keys('k2')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Past max-age: refetches again.
    now += 130_000;
    expect(await keys('k1')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('falls back to previously held keys when a refresh fetch fails', async () => {
    let now = NOW;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'k1' }] }), {
          headers: { 'cache-control': 'max-age=60' },
        }),
      )
      .mockResolvedValueOnce(new Response('oops', { status: 500 }));
    const keys = googleKeys(fetchMock as unknown as typeof fetch, () => now);

    expect(await keys('k1')).toBeDefined();
    now += 120_000;
    expect(await keys('k1')).toBeDefined();
    errSpy.mockRestore();
  });
});
