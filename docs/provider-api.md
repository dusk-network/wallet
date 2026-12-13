# Dusk Provider API

The Dusk Wallet extension announces a provider into web pages through **Dusk discovery events**. The provider itself is modeled after EIP-1193 (MetaMask's interface), but Dusk isn't EVM, so all methods use `dusk_*` prefixes.

The canonical discovery protocol is documented in [`@dusk/connect`](https://github.com/dusk-network/connect/blob/main/docs/wallet-discovery.md).

## Quick Start

Run this example in a JavaScript module or inside an async function; it uses
top-level `await` while collecting announcements. The collector below requires
Connect's conflict-aware discovery API; raw-provider users must also handle
later announcements/selection changes (or use the `DuskWallet` wrapper).

```js
import { requestDuskProviders } from "@dusk/connect";

const announced = await requestDuskProviders({ timeoutMs: 100 });
if (announced.some(({ info }) => info.conflicted)) throw new Error("Conflicting wallet identifiers");
if (announced.length > 1) throw new Error("Ask the user to choose a Dusk wallet");
const dusk = announced[0]?.provider;
if (!dusk) throw new Error("Dusk wallet not installed");

const { methods } = await dusk.request({ method: "dusk_getCapabilities" });
const required = [
  "dusk_requestProfiles",
  "dusk_getPublicBalance",
  "dusk_sendTransaction",
];
if (!required.every((method) => methods.includes(method))) {
  throw new Error("Selected wallet lacks required capabilities");
}

// Connect to one wallet profile (prompts user)
const [profile] = await dusk.request({ method: "dusk_requestProfiles" });

// Check balance
const { value } = await dusk.request({ method: "dusk_getPublicBalance" });
console.log(`Balance: ${value} LUX`);

// Send 1 DUSK
const { hash } = await dusk.request({
  method: "dusk_sendTransaction",
  params: {
    kind: "transfer",
    privacy: "public",
    to: profile.account,
    amount: "1000000000"  // 1 DUSK = 1e9 LUX
  }
});
```

## Discovery

Wallet discovery is event-based so multiple Dusk wallets can coexist on the page.

Canonical discovery events:

- `dusk:requestProvider`
- `dusk:announceProvider`

```js
window.addEventListener("dusk:announceProvider", (event) => {
  const { info, provider } = event.detail;
  console.log(info.uuid, info.name, info.rdns);
});

window.dispatchEvent(new Event("dusk:requestProvider"));
```

Announced provider metadata:

- `uuid`
- `name`
- `icon`
- `rdns`

```js
{
  info: {
    uuid: string,
    name: string,
    icon: string,
    rdns: string
  },
  provider: DuskProvider
}
```

Wallets may also expose a wallet-specific namespace for debugging or internal use, but dApps should treat the discovery events as the canonical integration surface.

The extension generates one random UUIDv4 per page/provider instance, reusing it
for all announcements. Its stable product hint is `network.dusk.wallet`; its
internal bridge routing ID remains separate and unchanged. Neither a UUID nor
an `rdns` match authenticates a wallet or proves that it is the official extension.

Do not bind to the first announcement. Repeated announcements from the same
object can update metadata; different objects claiming one UUID are a visible,
unselectable conflict, not a first/last-wins choice. Let the user choose among
unconflicted instances. Persist an `rdns` product hint only for unambiguous
restoration, not a session UUID as product identity; follow the canonical
[selection and migration rules](https://github.com/dusk-network/connect/blob/main/docs/wallet-discovery.md#selection-rules).
After selection, call the permissionless
`dusk_getCapabilities` method and confirm that `methods` contains every RPC the
dApp needs before using the provider.

Only one official Dusk extension build should be enabled per browser profile.
Official store and unpacked builds share an in-page installation key, so the
first injected build owns the official provider slot.

## Provider Surface

```js
provider = {
  // Core
  request({ method, params, expected }) → Promise<any>,

  // Events
  on(event, handler),
  once(event, handler),
  off(event, handler),
  removeListener(event, handler),
  removeAllListeners(event?),

  isConnected() → true,

  // Properties (read-only)
  chainId: string | null,
  node: { chainId: string, nodeUrl: string, networkName: string } | null,
  profiles: DuskProfile[],
  isAuthorized: boolean,
  isDusk: true
}
```

Optional `expected?: { chainId?: string, account?: string }` may be supplied on signing and sending methods (`dusk_sendTransaction`, `dusk_signMessage`, `dusk_signTypedData`, `dusk_signAuth`); mismatches reject with code `4900` and `data.reason === "context_changed"` before opening approval and again under the execution lock.

The provider starts emitting events after the first `request()` call or `on()` subscription.

A site learns nothing of the wallet's network before it connects: `chainId` is
`null` until then, `dusk_chainId` answers `null`, `dusk_getCapabilities`
leaves out the wallet's version and network, and `chainChanged` and
`duskNodeChanged` go only to connected sites. The answer to
`dusk_requestProfiles` or `dusk_requestShieldedAddress` brings the network:
`chainId` is set as the request resolves, and `connect` follows with it. After
a disconnect, `chainId` is `null` again.

---

## Types

| Type | Format | Example |
|------|--------|---------|
| `AccountId` | Base58 public account | `"2Z8m..."` |
| `Address` | Base58 shielded address | `"4Kp9..."` |
| `LuxString` | Decimal string (u64) | `"1000000000"` (= 1 DUSK) |
| `ChainId` | CAIP-2 `dusk:<id>` | `"dusk:1"` (mainnet) |

**Chain IDs:** `dusk:1` mainnet, `dusk:2` testnet, `dusk:3` devnet, each only for the exact node address `@dusk-network/networks` lists, and `dusk:0` for a node on this machine. Any other node gets `dusk:` + the FNV-1a32 hash of the node URL origin (decimal, moved past 255 if it lands below), and `networkName` `"Custom"`, whatever the node says of itself. Treat the value as CAIP-2, not as a bare decimal or hexadecimal number:

```js
const match = /^dusk:(\d+)$/.exec(chainId);
if (!match) throw new Error(`Unsupported Dusk chain ID: ${chainId}`);
const numericChainId = Number(match[1]);
```

**Byte strings:** Returned byte fields such as `signature` and `payload` use
`0x`-prefixed hexadecimal. If an ABI requires bare hex, normalize with
`value.replace(/^0x/, "")` at that boundary.

**Gas:** `{ limit: LuxString, price?: LuxString }` or omit for wallet defaults. A limit without a price pays the node's current gas price, as the wallet's own defaults do; a price without a limit is rejected. Transfer defaults are privacy-aware: public transfers use a lower Moonlight default, while shielded transfers use a higher Phoenix default.

---

## Methods

### `dusk_getCapabilities`

Get a machine-readable description of the provider surface (supported methods, tx kinds, limits).

This method does **not** require connection permission. Only a connected site gets `walletVersion`, `chainId`, `nodeUrl` and `networkName` in it.

```js
const caps = await dusk.request({ method: "dusk_getCapabilities" });
// → { methods: [...], txKinds: [...], limits: { maxFnArgsBytes: 65536, ... }, ... }
```

### `dusk_requestProfiles`

Connect the site to one wallet profile. Opens approval prompt.

```js
const profiles = await dusk.request({ method: "dusk_requestProfiles" });
// → [{ profileId, account }]

const profiles = await dusk.request({
  method: "dusk_requestProfiles",
  params: { shieldedReceiveAddress: true, reason: "payment_request" }
});
// → [{ profileId, account, shieldedAddress }]
```

The approval dialog shows the effective disclosure in one prompt: either public account only, or public account plus shareable shielded receive address. The shielded receive address is included only when requested and approved for that profile.

`account` is the Base58 encoding of the profile's 96-byte compressed Moonlight
BLS public key, not a separate address derived from that key. Decode `account`
when a contract ABI or cryptographic library needs the raw public-key bytes; no
additional wallet RPC or approval is required. The account remains unavailable
while the connected profile is locked.

`name` is the profile's `.dusk` name, on Mainnet and Testnet, sent only when the wallet checked in the last ten minutes that the name's `moonlight_address` record is `account`, and left out otherwise. It is for display.

---

### `dusk_profiles`

Get connected profile information without prompting.

```js
const profiles = await dusk.request({ method: "dusk_profiles" });
// → [] if not connected/locked, otherwise the approved profile
```

---

### `dusk_requestShieldedAddress`

Prompt for the selected profile's shareable shielded receive address.

```js
const result = await dusk.request({
  method: "dusk_requestShieldedAddress",
  params: { reason: "payment_request" }
});
// → { address, account, profileId, chainId }
```

---

### `dusk_chainId`

Get current chain ID (CAIP-2, `dusk:<id>`): `null` until the site connects.

```js
const chainId = await dusk.request({ method: "dusk_chainId" });
// → "dusk:2" (testnet), or null before connecting
```

---

### `dusk_switchNetwork`

Ask user to switch networks. Requires prior connection.

```js
// By preset (CAIP-2)
await dusk.request({
  method: "dusk_switchNetwork",
  params: { chainId: "dusk:1" }
});

// By URL
await dusk.request({
  method: "dusk_switchNetwork",
  params: { nodeUrl: "https://my-node.example.com" }
});
```

Returns `null`. Emits `chainChanged` and `duskNodeChanged` on success.

> Note: `chainId` must be CAIP-2 (`dusk:<id>`).

The window shows the node's host, and calls a node a network only at the exact address that network lists. A node added before keeps the chain ID it was added with; a site can't change it.

`dusk_sendTransaction` and the `dusk_sign*` methods reject, with why in the message, while the node answers `/on/node/info` with another chain ID than the one the wallet fixed for it: a known address's from `@dusk-network/networks`, a custom node's as it gave it when it was added. Every transaction carries that fixed chain ID.

---

### `dusk_getPublicBalance`

Get the connected profile's public balance. Requires connection + unlocked wallet.

```js
const bal = await dusk.request({ method: "dusk_getPublicBalance" });
// → { nonce: "42", value: "123000000000" }
```

Params naming an account (`{ account }`, or the account alone) or a profile (`{ profileId }`) are taken only for the connected profile: any other is rejected with `4100`, never answered with the connected profile's balance. Any other parameter, under any other key, is rejected with `-32602`.

---

### `dusk_estimateGas`

Get current gas price statistics from the node's mempool. Requires connection.

```js
const gas = await dusk.request({
  method: "dusk_estimateGas",
  params: { maxTransactions: 100 }  // optional, defaults to 100
});
// → { average: "1", max: "1", median: "1", min: "1" }
```

Returns gas prices in Lux (1 Lux = 10⁻⁹ DUSK). Values default to `"1"` when the mempool is empty.

---

### `dusk_sendTransaction`

Send a transaction. The wallet shows an approval prompt where users can adjust gas.

#### Transfer

```js
const tx = await dusk.request({
  method: "dusk_sendTransaction",
  params: {
    kind: "transfer",
    privacy: "public",       // "public" | "shielded" is required
    to: "2Z8m...",           // AccountId for public, Address for shielded
    amount: "1000000000",    // 1 DUSK in LUX
    memo: "optional",
    gas: { limit: "2000000" }   // optional; price defaults to the node's, shielded limits default higher
  }
});
// → { hash: "abc...", nonce: "5" }
```

Transfers must declare their privacy rail. The wallet rejects missing or invalid `privacy`, public transfers to shielded addresses, and shielded transfers to public accounts.

#### Contract Call

```js
const tx = await dusk.request({
  method: "dusk_sendTransaction",
  params: {
    kind: "contract_call",
    privacy: "public",        // "public" | "shielded"
    contractId: "0x02000...",  // 32 bytes
    fnName: "stake",
    fnArgs: "0x...",           // bytes; prefer hex, base64, or number[] for transport
    amount: "0",               // transfer value
    deposit: "1000000000",     // deposit amount
    gas: { limit: "500000000", price: "1" },
    display: { /* shown in approval UI */ }
  }
});
```

`fnArgs` max: 64 KiB. Memo not allowed for contract calls.

At the provider boundary, send `fnArgs` as `0x`-hex, base64, or `number[]`.
Do not rely on a `Uint8Array` surviving extension messaging: Chrome serializes
extension messages and can turn typed arrays into plain objects. Convert encoded
arguments before calling the provider; Firefox structured cloning may otherwise
hide this portability bug.

`display` is an optional JSON-serializable object. The wallet renders the whole
object as **site-provided, unverified** details; it does not interpret a stable
field schema. A short `{ label: "Human-readable action" }` is the recommended
minimum for custom calls with opaque arguments. Users must still verify the
contract ID, function, amounts, and deposit shown separately by the wallet.

Under Details, the approval shows every call's function and its arguments'
size and SHA-256 (`40 bytes · sha256=2f64b19f5ac0…731c7c2a`), so a dApp can
show the same line for users to match, with the bytes and the `display`
object. The wallet reads the DuskEVM bridge's own calls on
Testnet, through the Testnet node: `depositETHToWithValue` on the
L1StandardBridge (the DuskEVM recipient and amount, checked against the
`deposit`), and `proveWithdrawalTransaction` and
`finalizeWithdrawalTransaction` on the OptimismPortal (the withdrawal's amount
and the Dusk account it pays, on the bridge's own route: from DuskEVM's
messenger to Dusk's, relaying DuskEVM's bridge to Dusk's). It marks them
"Known DuskEVM bridge call". Arguments that don't decode exactly as the bridge
encodes them stay opaque, with a warning on a call to the bridge's contracts,
and so does every call on Mainnet until the bridge is configured there.

The wallet also reads DRC20 token calls (`transfer`, `approve`,
`transfer_from`, `increase_allowance` and `decrease_allowance`) in the form
the DRC20 standard in dusk-network/contracts takes, as Dusk Connect's DRC20
helper writes them from 0.3.0, and in the older tokens' form: whom the call
pays or lets spend, and its exact amount in the token's decimals. Arguments
that don't read back exactly as one such call stay opaque, with a warning when
a token's driver reads them; an `approve` or `increase_allowance` among them
waits for the user to type MAX, as an unlimited allowance does.

---

### `dusk_watchAsset`

Prompt the user to add a **DRC20** token or **DRC721** NFT to the wallet's Assets UI (approval required).

Requires prior profile connection and an unlocked wallet.

Assets are stored per **(network + selected account/profile)**.

```js
// Watch/import a DRC20 token by contractId
await dusk.request({
  method: "dusk_watchAsset",
  params: {
    type: "DRC20",
    options: {
      contractId: "0x02000..." // 32 bytes
      // image: "https://..."  // optional hint (may be ignored by the wallet)
    }
  }
});

// Watch/import a DRC721 NFT by contractId + tokenId (u64 decimal string)
await dusk.request({
  method: "dusk_watchAsset",
  params: {
    type: "DRC721",
    options: {
      contractId: "0x02000...", // 32 bytes
      tokenId: "1"
      // image: "https://..."  // optional hint (may be ignored by the wallet)
    }
  }
});
```

The wallet verifies on-chain metadata before persisting the asset.

For `type: "DRC721"`, the wallet also verifies the connected account currently owns `tokenId`.

Returns `true` on success. Throws `4001` if rejected, `4100` if not connected.

---

### `dusk_signMessage`

Sign arbitrary **bytes** for low-level off-chain use.

Requires connection + unlocked wallet.

`message` must be bytes in an explicit encoding: a `0x`-prefixed hex string
(bare hex is read as hex too, as Dusk Connect writes bytes), a
`base64:`-prefixed base64 string, a `Uint8Array`, an `ArrayBuffer` or a
`number[]` of byte values. Any other string, plain text included, is rejected
with `INVALID_PARAMS` rather than guessed at: to sign text, send its UTF-8
bytes, for example as `0x` + hex. Unprefixed base64 is no longer accepted.
A `Uint8Array` works in Chrome too, whose extension messaging delivers it as
an object with keys `"0"` to `"n-1"`: the wallet reads that back as bytes when
every value is an integer from 0 to 255. An `ArrayBuffer` arrives in Chrome as
an empty object and is refused; send its bytes as a `Uint8Array` instead.

> The wallet does **not** sign the caller's bytes directly. It signs a Moonlight memo whose text begins with `Dusk Connect SignMessage v1` and includes the origin, chain ID, account, SHA-256 message hash, and message length. The resulting signature will not verify as a raw BLS short-signature over a caller-supplied 32-byte digest. Do not use this method for on-chain digest verification; raw-digest signing is tracked in [#90](https://github.com/dusk-network/wallet/issues/90). The approval UI may show a readable UTF-8 preview when safe; binary, invalid, or large messages are shown as opaque bytes with hash and length. Prefer `dusk_signAuth` for login/session authentication flows.

```js
const sig = await dusk.request({
  method: "dusk_signMessage",
  params: { message: "0x48656c6c6f" } // bytes: 0x-hex, "base64:…", Uint8Array, ArrayBuffer or number[]
});
// → { account, origin, chainId, messageHash, messageLen, signature, payload }
```

---

### `dusk_signTypedData`

Sign **structured, human-renderable data** — the Dusk analogue of `eth_signTypedData_v4`. Prefer this over `dusk_signMessage` whenever the payload has shape (an order, a permit, a login envelope with typed fields), since the approval UI can render the fields instead of a raw byte preview.

Requires connection + unlocked wallet.

Full normative spec (type expressions, encoding, domain separator, origin binding, digest, limits, versioning): [Dusk Typed Data](https://github.com/dusk-network/typed-data/blob/main/docs/typed-data-v1.md).
Wallet consumes the shared package; see [integration and provenance](typed-data-v1.md).

```js
const result = await dusk.request({
  method: "dusk_signTypedData",
  params: {
    version: 1, // optional, defaults to 1; an unrecognized version is rejected rather than silently downgraded
    domain: {
      name: "Example dApp",
      version: "1",
      chainId: "dusk:2", // MUST match the wallet's active chain, checked both before and after approval
      // verifyingContract: "0x..." // optional, 32-byte hex; defaults to 32 zero bytes
    },
    types: {
      DuskTypedDataDomain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "string" },
        { name: "verifyingContract", type: "bytes32" },
      ],
      Mail: [
        { name: "to", type: "string" },
        { name: "contents", type: "string" },
      ],
    },
    primaryType: "Mail",
    message: { to: "alice", contents: "hello" },
    // `origin` is NOT a caller-supplied field: the wallet injects its own
    // trusted view of the requesting page and ignores/overwrites anything
    // sent here.
  },
});
// → { account, publicKeyHex, origin, chainId, primaryType, digestHex, signature }
```

The result:

- `account` / `publicKeyHex` — the signing Moonlight account, base58 and raw compressed-G2-hex forms of the same key.
- `origin` — the exact origin string the wallet bound into the digest (spec section 8). Echoed because it is a digest input the caller does not control.
- `chainId` — the CAIP-2 chain the signer was on when it signed.
- `primaryType` — the `primaryType` that was signed.
- `digestHex` — the bare 32-byte digest (spec section 9), suitable for display and cross-checking. The signature itself covers a tagged wrapper around this digest, not the bare digest.
- `signature` — `0x`-hex compressed G1 short signature.

Field names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`. String values must be
well-formed Unicode: unpaired UTF-16 surrogates are rejected, not replaced with
U+FFFD. Valid Unicode is hashed without normalization. The compact approval
preview replaces control and Unicode `Bidi_Control` characters, visibly escapes
Unicode formatting controls and line separators, and flags non-NFC sequences.
These are review notices, not claims that legitimate shaping or emoji are malicious.
Empty structs are shown as `{}` with their paths and declared types, including
array elements. The preview remains bounded to 200 rows, depth 8 and 2048 source
code points per string; clipping is disclosed. Byte previews summarize decoded
hex bytes, including uppercase-prefixed and prefixless input.

**Full signing request** expands a read-only, keyboard-scrollable escaped-JSON
view of the complete domain, schema, message and wallet-injected origin, including
omitted preview values and original bytes. Non-ASCII characters use `\uXXXX`
escapes (surrogate pairs for supplementary characters); parsing the JSON recovers
the original strings without normalization. The implicit `verifyingContract`
default is disclosed as "None (32 zero bytes)". Unused types and extra metadata do not
contribute to the digest.

Both views use a snapshot whose digest is checked by the shared library against
the pending signing digest. If serialization fails, that digest differs, the
approximate early construction-work budget is exceeded, or the final escaped
text exceeds the strict 2 MiB limit (2,097,152 ASCII characters), Sign is disabled
with an explanation and Reject remains available. The early counter is not exact
output-size accounting: serialization and escaping can temporarily construct text
larger than the final limit before it is rejected. Neither check is a peak-memory
guarantee. These are local signer display limits, not new hash/verification
validity rules. Neither view is fed back into signing.

The wallet advertises supported versions as an array via `dusk_getCapabilities().features.signTypedDataVersions` (currently `[1]`), not a single scalar, so a caller can pick the highest version it understands and detect when a version it relies on is deprecated.

Use `verifyTypedDataSignature` from `@dusk/typed-data/bls` with trusted
`{ chainId, origin }` expectations and check `result.ok`, not the truthiness of the
result object. Hash the original request with the wallet-returned origin; do not
trust the returned `digestHex` alone. The application still owns signer identity,
authorization and replay/expiry checks.

---

### `dusk_signAuth`

Sign a canonical login envelope (origin + chainId + nonce + timestamps).

Requires connection + unlocked wallet.

The signed Moonlight memo begins with `Dusk Connect SignAuth v1` and contains
the account, optional statement, origin URI, chain ID, nonce, issue time, and
expiration time. It is a login envelope, not a raw BLS signature over a dApp or
contract digest. Do not use it for on-chain digest verification; see
[#90](https://github.com/dusk-network/wallet/issues/90).

```js
const auth = await dusk.request({
  method: "dusk_signAuth",
  params: { nonce: "server-provided-nonce", statement: "optional" }
});
// → { account, origin, chainId, nonce, issuedAt, expiresAt, message, signature, payload }
```

---

### `dusk_disconnect`

Revoke site permission, on every wallet in the extension.

```js
await dusk.request({ method: "dusk_disconnect" });
// → true
```

Emits `disconnect`.

---

### `dusk_openPaymentLink`

Hand a request link over to the wallet's own Send, filled in, for the person
to review and confirm there. It needs no connection, and tells the page
nothing of the wallet. Only a network's own web wallet (or one on this
machine) may ask, only for a link to its own Send, and only from a press of
the person's.

```js
const opened = await dusk.request({
  method: "dusk_openPaymentLink",
  params: { link: location.href }
});
// → true once Send opened; false with no wallet in the extension to pay it with
```

Throws `-32602` for a link that isn't a request link to the asking web
wallet's own Send, or one Send would refuse, as a recipient it can't pay or a
field said twice, with Send's words for why, and `4100` when the browser says
the page had no press as it asked. A page that offers this itself can turn off the extension's own
offer card with `<meta name="dusk-wallet-request-handoff" content="1">` in
its head.

---

## Events

```js
dusk.on("connect", ({ chainId }) => { });
dusk.on("disconnect", ({ code, message }) => { });
dusk.on("profilesChanged", (profiles) => { });
dusk.on("chainChanged", (chainId) => { });
dusk.on("duskNodeChanged", ({ chainId, nodeUrl, networkName }) => { });
```

| Event | Payload | When |
|-------|---------|------|
| `connect` | `{ chainId }` | Permission granted, or the user switched to a wallet the site is connected to |
| `disconnect` | `{ code: 4900, message }` | Permission revoked, the connection reached the end the user set for it, or the user switched to a wallet the site isn't connected to |
| `profilesChanged` | `DuskProfile[]` | Lock/unlock, connect/disconnect, selected profile or wallet changes, profile grant changes, or the profile's `.dusk` name changes |
| `chainChanged` | `ChainId` | Network changed (different chain ID), to connected sites |
| `duskNodeChanged` | `{ chainId, nodeUrl, networkName }` | Node URL changed (even same chain), to connected sites |

---

## Errors

| Code | Name | Meaning |
|------|------|---------|
| `4001` | USER_REJECTED | User closed or rejected prompt |
| `4100` | UNAUTHORIZED | Not connected, locked, or no wallet |
| `4200` | UNSUPPORTED | Feature not available |
| `4900` | DISCONNECTED | Extension unavailable |
| `-32002` | REQUEST_PENDING | The site's request before this one still waits for the user's answer: nothing was refused |
| `-32601` | METHOD_NOT_FOUND | Unknown method |
| `-32602` | INVALID_PARAMS | Bad parameters |
| `-32603` | INTERNAL | Something broke, such as a prompt the wallet couldn't show: nothing was approved, and the user didn't refuse |

Errors are thrown as `Error` objects with `.code`, `.message`, and optional `.data`.

---

## Full Example

Run this example in a JavaScript module or inside an async function, with the
same conflict-aware discovery and lifetime caveats as Quick Start.

```js
import { requestDuskProviders } from "@dusk/connect";

const announced = await requestDuskProviders({ timeoutMs: 100 });
if (announced.some(({ info }) => info.conflicted)) throw new Error("Conflicting wallet identifiers");
if (announced.length > 1) throw new Error("Ask the user to choose a Dusk wallet");
const dusk = announced[0]?.provider;
if (!dusk) throw new Error("Dusk wallet not installed");

const { methods } = await dusk.request({ method: "dusk_getCapabilities" });
const required = [
  "dusk_requestProfiles",
  "dusk_getPublicBalance",
  "dusk_sendTransaction",
];
if (!required.every((method) => methods.includes(method))) {
  throw new Error("Selected wallet lacks required capabilities");
}

// Subscribe to state changes
dusk.on("chainChanged", id => console.log("Chain:", id));

// Connect
const [profile] = await dusk.request({ method: "dusk_requestProfiles" });
console.log("Connected:", profile.profileId, profile.account);

// Read balance
const { value } = await dusk.request({ method: "dusk_getPublicBalance" });
console.log("Balance:", value, "LUX");

// Transfer
const { hash } = await dusk.request({
  method: "dusk_sendTransaction",
  params: {
    kind: "transfer",
    privacy: "public",
    to: "2Z8mRecipient...",
    amount: "500000000"  // 0.5 DUSK
  }
});
console.log("TX:", hash);
```
