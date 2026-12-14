export const settle = () => new Promise(resolve => setTimeout(resolve, 0));

export async function holdStorageLock(key) {
  const { WALLET_LIFECYCLE_LOCK, withStorageLock } = await import("../storageLock.js");
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const lock = withStorageLock(key ?? WALLET_LIFECYCLE_LOCK, () => {
    started.resolve();
    return gate.promise;
  });
  await started.promise;
  return () => {
    gate.resolve();
    return lock;
  };
}

export function backgroundSender(host, defaultSender = {}) {
  return async (message, sender = defaultSender) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("sendResponse timed out")), 1000);
    host.listener(message, sender, response => {
      clearTimeout(timeout);
      resolve(response);
    });
  });
}

export function connected(accountIndex = 0, shieldedReceiveAddress = false, updatedAt = 1) {
  return {
    profileId: `account:${accountIndex}:acct${accountIndex}`,
    accountIndex,
    grants: { publicAccount: true, shieldedReceiveAddress },
    connectedAt: 1,
    updatedAt,
  };
}
