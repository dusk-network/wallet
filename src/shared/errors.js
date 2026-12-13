// Minimal EIP-1193-ish error helpers
export function rpcError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

/** What a send says that the wallet refused for want of the password (sendPassword.js). */
export const SEND_PASSWORD_WAITS = "It waits for your password, so nothing was sent.";

export const ERROR_CODES = {
  USER_REJECTED: 4001,
  // A request of the site's waits for an answer already (EIP-1474's resource unavailable).
  REQUEST_PENDING: -32002,
  UNAUTHORIZED: 4100,
  UNSUPPORTED: 4200,
  DISCONNECTED: 4900,
  INTERNAL: -32603,
  INVALID_PARAMS: -32602,
  METHOD_NOT_FOUND: -32601,
};
