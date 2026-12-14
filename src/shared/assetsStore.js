import { keyedStore } from "./keyedStore.js";
import { bytesToHex, hexToBytes } from "./bytes.js";
import { STORAGE_KEYS } from "./storage.js";

function normalizeWalletId(walletId) {
  const id = String(walletId ?? "").trim();
  if (!id) throw new Error("walletId is required");
  return id;
}

function normalizeNetworkKey(networkKey) {
  const k = String(networkKey ?? "").trim();
  if (!k) throw new Error("networkKey is required");
  return k;
}

function normalizeProfileIndex(profileIndex) {
  const n = Number(profileIndex);
  if (!Number.isFinite(n) || n < 0) throw new Error("profileIndex must be a non-negative number");
  return Math.floor(n);
}

export function normalizeContractId(contractId) {
  // Canonical format: 0x + 64 lowercase hex chars.
  try {
    const bytes =
      contractId instanceof Uint8Array
        ? contractId
        : Array.isArray(contractId)
          ? new Uint8Array(contractId)
          : hexToBytes(contractId);
    if (bytes.length !== 32) throw new Error("contractId must be 32 bytes");
    return `0x${bytesToHex(bytes)}`;
  } catch {
    throw new Error("Invalid contractId (expected 32-byte hex string or bytes)");
  }
}

function normalizeTokenId(tokenId) {
  const raw = String(tokenId ?? "").trim();
  if (!raw) throw new Error("tokenId is required");
  let n;
  try {
    n = BigInt(raw);
  } catch {
    throw new Error("tokenId must be a u64 decimal string");
  }
  if (n < 0n || n > 18446744073709551615n) throw new Error("tokenId out of range for u64");
  return n.toString();
}

function normalizeDecimals(decimals) {
  const n = Number(decimals);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(255, Math.floor(n));
}

function normalizeName(s, maxLen = 64) {
  const out = String(s ?? "").trim().replace(/\s+/g, " ");
  if (!out) return "";
  return out.length > maxLen ? out.slice(0, maxLen) : out;
}

function normalizeTokenDriver(driver) {
  const raw = String(driver ?? "").trim().toLowerCase();
  if (!raw || raw === "drc20") return undefined;
  if (raw === "sozu_staked_dusk") return "sozu_staked_dusk";
  throw new Error(`Unsupported token driver: ${raw}`);
}

const assets = keyedStore(STORAGE_KEYS.ASSETS);

function location(walletId, networkKey, profileIndex) {
  return [normalizeWalletId(walletId), normalizeNetworkKey(networkKey), normalizeProfileIndex(profileIndex)];
}

function bucket(all, [id, net, idx]) {
  const profile = all[id]?.[net]?.[idx];
  return {
    tokens: Array.isArray(profile?.tokens) ? profile.tokens : [],
    nfts: Array.isArray(profile?.nfts) ? profile.nfts : [],
  };
}

export async function getWatchedAssets(walletId, networkKey, profileIndex) {
  const path = location(walletId, networkKey, profileIndex);
  return bucket(await assets.read(), path);
}

function update(path, kind, matches, add) {
  return assets.edit(async (all, save) => {
    const [id, net, idx] = path;
    const wallet = all[id] ?? {};
    const network = wallet[net] ?? {};
    const profile = bucket(all, path);
    profile[kind] = profile[kind].filter(item => !matches(item));
    if (add) profile[kind].unshift({ ...add, addedAt: Date.now() });
    const next = { ...network, [idx]: { ...network[idx], ...profile } };
    await save({ ...all, [id]: { ...wallet, [net]: next } });
    return profile;
  });
}

const tokenIs = id => item => String(item?.contractId) === id;
const nftIs = (id, tokenId) => item => String(item?.contractId) === id && String(item?.tokenId) === tokenId;

export async function watchToken(walletId, networkKey, profileIndex, token) {
  const path = location(walletId, networkKey, profileIndex);
  const contractId = normalizeContractId(token?.contractId);
  const driver = normalizeTokenDriver(token?.driver);
  return update(path, "tokens", tokenIs(contractId), {
    type: "DRC20", contractId, name: normalizeName(token?.name), symbol: normalizeName(token?.symbol, 16),
    decimals: normalizeDecimals(token?.decimals), ...(driver && { driver }),
  });
}

export async function unwatchToken(walletId, networkKey, profileIndex, contractId) {
  return update(location(walletId, networkKey, profileIndex), "tokens", tokenIs(normalizeContractId(contractId)));
}

export async function watchNft(walletId, networkKey, profileIndex, nft) {
  const path = location(walletId, networkKey, profileIndex);
  const contractId = normalizeContractId(nft?.contractId);
  const tokenId = normalizeTokenId(nft?.tokenId);
  return update(path, "nfts", nftIs(contractId, tokenId), {
    type: "DRC721", contractId, tokenId, name: normalizeName(nft?.name), symbol: normalizeName(nft?.symbol, 16),
    tokenUri: String(nft?.tokenUri ?? "").trim(),
  });
}

export async function unwatchNft(walletId, networkKey, profileIndex, contractId, tokenId) {
  return update(location(walletId, networkKey, profileIndex), "nfts", nftIs(normalizeContractId(contractId), normalizeTokenId(tokenId)));
}

export const forgetWalletAssets = assets.forget;
export const keepOnlyAssetsOf = assets.keepOnly;
