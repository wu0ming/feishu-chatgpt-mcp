import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';

const accounts = 'https://accounts.feishu.cn';
const openApi = 'https://open.feishu.cn';
const leaseDuration = 45_000;
const feishuIdentityClaims = new Set(['auth:user.id:read', 'user_profile']);

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  const value = await response.json();
  return { ok: response.ok, value };
}

export function credentialStore({ appId, appSecret, encryptionKey, policy, batches }) {
  const db = new Firestore();
  const key = Buffer.from(encryptionKey, 'hex');
  if (key.length !== 32) throw new Error('Invalid token encryption key');
  const user = db.doc('feishu_oauth/user');
  const allowedUser = new Set(policy.scopes.user);
  const allowedTenant = new Set(policy.scopes.tenant);
  let tenant;

  function seal(data) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
  }

  function open(data) {
    const value = Buffer.from(data, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    cipher.setAuthTag(value.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]));
  }

  async function userState() {
    const saved = (await user.get()).data();
    return saved?.data ? open(saved.data) : { grants: {}, pending: {} };
  }

  async function leased(action) {
    const leaseId = randomUUID();
    const record = await db.runTransaction(async (transaction) => {
      const existing = (await transaction.get(user)).data();
      if (existing?.leaseExpiry > Date.now()) throw new Error('OAuth request already in progress');
      transaction.set(user, { leaseId, leaseExpiry: Date.now() + leaseDuration }, { merge: true });
      return existing?.data ? open(existing.data) : { grants: {}, pending: {} };
    });
    const update = await action(record).catch(async (error) => {
      await finish(undefined);
      throw error;
    });
    await finish(update.record);
    return update.result;

    async function finish(next) {
      await db.runTransaction(async (transaction) => {
        const state = (await transaction.get(user)).data();
        if (state?.leaseId !== leaseId) throw new Error('OAuth lease expired');
        transaction.set(user, { data: next === undefined ? state.data ?? null : seal(next) });
      });
    }
  }

  async function tenantInfo() {
    if (tenant?.refreshAt > Date.now()) return tenant;
    const { ok, value } = await jsonRequest(`${openApi}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    if (!ok || value.code !== 0 || typeof value.tenant_access_token !== 'string') {
      throw new Error('Feishu rejected the application credential');
    }
    const token = value.tenant_access_token;
    const application = await jsonRequest(`${openApi}/open-apis/application/v6/applications/${appId}?lang=zh_cn`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const grants = application.value.data?.app?.scopes;
    if (!application.ok || application.value.code !== 0 || !Array.isArray(grants) || !grants.length
        || !grants.every(({ scope, token_types: types }) => typeof scope === 'string' && Array.isArray(types))) {
      throw new Error('Unable to verify the live application scopes');
    }
    const forIdentity = (identity) => new Set(grants
      .filter(({ token_types: types }) => types.includes(identity)).map(({ scope }) => scope));
    tenant = { token, scopes: forIdentity('tenant'), userScopes: forIdentity('user'), refreshAt: Date.now() + 30_000 };
    return tenant;
  }

  function tokenRecord(data) {
    if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string'
        || typeof data.scope !== 'string' || !data.scope.trim() || !Number.isFinite(data.expires_in)
        || data.expires_in < 60 || (data.token_type && data.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('Feishu did not return a renewable bearer credential');
    }
    const returned = [...new Set(data.scope.trim().split(/\s+/))];
    const unexpected = returned.filter((scope) => !allowedUser.has(scope) && !feishuIdentityClaims.has(scope));
    if (unexpected.length) {
      const identifiers = unexpected.filter((scope) => /^[a-z][a-z0-9_.:-]{0,95}$/.test(scope)).slice(0, 12);
      throw new Error(`Feishu granted scopes outside the user allowlist (${unexpected.length}): ${identifiers.join(', ')}`);
    }
    const scopes = returned.filter((scope) => allowedUser.has(scope));
    if (!scopes.length) throw new Error('Feishu did not return permitted operation scopes');
    return { token: data.access_token, refreshToken: data.refresh_token, scopes,
      expires: Date.now() + data.expires_in * 1000 };
  }

  async function exchange(body) {
    return jsonRequest(`${accounts}/oauth/v3/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...body, client_id: appId, client_secret: appSecret }),
    });
  }

  async function readSubject(token) {
    const { ok, value } = await jsonRequest(`${openApi}/open-apis/authen/v1/user_info`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const subject = value.data?.open_id;
    if (!ok || value.code !== 0 || typeof subject !== 'string' || !subject) {
      throw new Error('Unable to verify the Feishu user identity');
    }
    return subject;
  }

  const matches = (grant, options) => options.length === 0
    || options.some((choice) => choice.every((scope) => grant.scopes.includes(scope)));
  function resultFor(grant) {
    if (grant.scopes.some((scope) => !allowedUser.has(scope))) throw new Error('Stored user scope policy changed');
    return { token: grant.token, scopes: new Set(grant.scopes) };
  }

  async function renew(record, batch) {
    const grant = record.grants[batch];
    if (!grant) throw new Error('Feishu user authorization is required');
    const { ok, value } = await exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken });
    if (!ok || value.error || (value.code && value.code !== 0)) throw new Error('Feishu user authorization needs renewal');
    const renewed = tokenRecord(value);
    record.grants[batch] = renewed;
    return renewed;
  }

  return {
    async ownerOpenId() {
      return (await userState()).subject;
    },
    async audit() {
      const live = await tenantInfo();
      return {
        expected: { tenant: allowedTenant.size, user: allowedUser.size },
        missing: {
          tenant: [...allowedTenant].filter((scope) => !live.scopes.has(scope)),
          user: [...allowedUser].filter((scope) => !live.userScopes.has(scope)),
        },
        extra: {
          tenant: [...live.scopes].filter((scope) => !allowedTenant.has(scope)),
          user: [...live.userScopes].filter((scope) => !allowedUser.has(scope)),
        },
      };
    },
    async status() {
      const record = await userState();
      const union = new Set(Object.values(record.grants).flatMap((grant) => grant.scopes));
      return { ready: union.size > 0, scopes: union.size, expected: allowedUser.size,
        batches: batches.map((scopes, index) => ({
          batch: index + 1, status: record.grants[index + 1] ? 'authorized' : 'pending',
          missing: scopes.filter((scope) => !record.grants[index + 1]?.scopes.includes(scope)).length,
        })) };
    },
    async start(batch) {
      const live = await tenantInfo();
      const actual = batches[batch - 1];
      if (live.userScopes.size !== allowedUser.size || [...allowedUser].some((scope) => !live.userScopes.has(scope))
          || !actual?.length || !actual.every((scope) => allowedUser.has(scope))) {
        throw new Error('Live Feishu user scopes do not match the requested allowlist');
      }
      return leased(async (record) => {
        const basic = Buffer.from(`${appId}:${appSecret}`).toString('base64');
        const { ok, value } = await jsonRequest(`${accounts}/oauth/v1/device_authorization`, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
          body: new URLSearchParams({ client_id: appId, scope: actual.join(' ') }),
        });
        const verificationUrl = value.verification_uri_complete ?? value.verification_uri;
        if (!ok || !value.device_code || !verificationUrl) {
          const reason = Number.isInteger(value.code) ? ` (${value.code})` : '';
          throw new Error(`Feishu rejected device authorization${reason}`);
        }
        const link = new URL(verificationUrl);
        if (link.protocol !== 'https:' || !['accounts.feishu.cn', 'open.feishu.cn', 'passport.feishu.cn'].includes(link.hostname)) {
          throw new Error('Unexpected Feishu authorization origin');
        }
        const seconds = Number(value.expires_in ?? 240);
        const interval = Number(value.interval ?? 5);
        if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(interval) || interval <= 0) {
          throw new Error('Invalid authorization expiration');
        }
        record.pending[batch] = { code: value.device_code, expires: Date.now() + seconds * 1000,
          interval: interval * 1000, next: Date.now() + interval * 1000 };
        return { record, result: { batch, verificationUrl, expiresIn: seconds, scopeCount: actual.length } };
      });
    },
    async complete(batch) {
      return leased(async (record) => {
        const request = record.pending[batch];
        if (!request || request.expires <= Date.now()) {
          return { result: { batch, state: record.grants[batch] ? 'authorized' : 'expired' } };
        }
        if (request.next > Date.now()) return { result: { batch, state: 'pending' } };
        const { value, ok } = await exchange({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: request.code });
        if (['authorization_pending', 'slow_down'].includes(value.error)) {
          const interval = request.interval + (value.error === 'slow_down' ? 5000 : 0);
          record.pending[batch] = { ...request, interval, next: Date.now() + interval };
          return { record, result: { batch, state: 'pending' } };
        }
        delete record.pending[batch];
        if (!ok || value.error || (value.code && value.code !== 0)) {
          return { record, result: { batch, state: 'failed', code: Number.isInteger(value.code) ? value.code : null } };
        }
        const grant = tokenRecord(value);
        const subject = await readSubject(grant.token);
        if (record.subject && subject !== record.subject) {
          return { record, result: { batch, state: 'different-account' } };
        }
        record.subject = subject;
        record.grants[batch] = grant;
        return { record, result: { batch, state: 'authorized', scopeCount: grant.scopes.length,
          missing: batches[batch - 1].filter((scope) => !grant.scopes.includes(scope)) } };
      });
    },
    async refresh(batch) {
      return leased(async (record) => {
        const grant = await renew(record, batch);
        return { record, result: { batch, state: 'refreshed', scopes: grant.scopes.length } };
      });
    },
    async get(identity, options = []) {
      if (identity === 'tenant') {
        const live = await tenantInfo();
        if (live.scopes.size !== allowedTenant.size || [...live.scopes].some((scope) => !allowedTenant.has(scope))) {
          throw new Error('Live Feishu tenant scopes differ from the allowlist');
        }
        return { token: live.token, scopes: live.scopes };
      }
      const findGrant = (state) => Object.entries(state.grants)
        .filter(([, grant]) => matches(grant, options))
        .sort(([, a], [, b]) => b.expires - a.expires)[0];
      const best = findGrant(await userState());
      if (!best) throw new Error('Feishu user authorization is required for this operation');
      if (best[1].expires > Date.now() + 90_000) return resultFor(best[1]);
      return leased(async (record) => {
        const entry = findGrant(record);
        if (!entry) throw new Error('Feishu user authorization is required for this operation');
        const [batch, grant] = entry;
        if (grant.expires > Date.now() + 90_000) return { result: resultFor(grant) };
        return { record, result: resultFor(await renew(record, batch)) };
      });
    },
  };
}
