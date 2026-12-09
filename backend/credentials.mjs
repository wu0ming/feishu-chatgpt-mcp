import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';

import { feishuCredentials } from './feishu-auth.mjs';

const leaseDuration = 45_000;

export function credentialStore({ appId, appSecret, encryptionKey, policy, batches }) {
  const db = new Firestore();
  const key = Buffer.from(encryptionKey, 'hex');
  if (key.length !== 32) throw new Error('Invalid token encryption key');
  const user = db.doc('feishu_oauth/user');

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

  return feishuCredentials({ appId, appSecret, policy, batches, userState, leased });
}
