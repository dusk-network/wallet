# Architecture

> Technical deep-dive into the Dusk Wallet architecture.

## Overview

Dusk Wallet is architected as a multi-host self-custody wallet:

- **Browser Extension** (Chrome and Firefox builds live in this repository)
- **Shared runtime for native hosts** (Tauri-oriented abstractions exist in the codebase)

At the moment, this public repository is extension-first. The native Tauri wrappers and
app-level configuration are not checked in here yet, so references to Tauri in this
document describe the shared architecture target rather than a fully published desktop or
mobile app in this repository.

The architecture prioritizes:
1. **Security** — Mnemonic never leaves device, encrypted at rest
2. **Code reuse** — Shared core logic across all platforms
3. **dApp compatibility** — Event-based wallet discovery + EIP-1193-like provider API

---

## High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         User Interface                          │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────────┐ │
│  │  Popup   │  │   Full   │  │ Notifi-  │  │   Options/       │ │
│  │  (420px) │  │  Window  │  │ cation   │  │   Settings       │ │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └────────┬─────────┘ │
└───────┼─────────────┼─────────────┼─────────────────┼───────────┘
        │             │             │                 │
        └─────────────┴──────┬──────┴─────────────────┘
                             │
┌────────────────────────────┼────────────────────────────────────┐
│                    Message Bus                                   │
│  ┌─────────────────────────┴─────────────────────────────────┐  │
│  │  Extension: chrome.runtime / Tauri: localBus (in-process) │  │
│  └─────────────────────────┬─────────────────────────────────┘  │
└────────────────────────────┼────────────────────────────────────┘
                             │
┌────────────────────────────┼────────────────────────────────────┐
│                    Background / Service                          │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────────┐ │
│  │  RPC     │  │ Pending  │  │  dApp    │  │   Auto-lock      │ │
│  │ Handler  │  │ Approvals│  │  Events  │  │   Timer          │ │
│  └────┬─────┘  └──────────┘  └──────────┘  └──────────────────┘ │
└───────┼─────────────────────────────────────────────────────────┘
        │
┌───────┼─────────────────────────────────────────────────────────┐
│       │              Offscreen Document (Extension only)         │
│       │    ┌─────────────────────────────────────────────────┐  │
│       └───►│              Wallet Engine                      │  │
│            │  ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌────────┐ │  │
│            │  │ w3sper  │ │  Vault  │ │Shielded │ │ Tx     │ │  │
│            │  │ Network │ │  Crypto │ │ Store   │ │ Build  │ │  │
│            │  └─────────┘ └─────────┘ └─────────┘ └────────┘ │  │
│            └─────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│                      External Services                           │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────┐   │
│  │  Rusk Node   │  │   Prover     │  │   Archiver           │   │
│  │  (HTTP/RUES) │  │   Service    │  │   (History)          │   │
│  └──────────────┘  └──────────────┘  └──────────────────────┘   │
└─────────────────────────────────────────────────────────────────┘
```

---

## Directory Structure

```
src/
├── background/           # Extension service worker
│   ├── index.js          # Entry point, message routing
│   ├── rpc.js            # dApp RPC handler
│   ├── offscreen.js      # Engine bridge (extension)
│   ├── pending.js        # Approval queue
│   ├── dappEvents.js     # Event broadcasting
│   └── txNotify.js       # Notifications
│
├── ui/
│   ├── popup/            # Main wallet interface
│   │   ├── app.js        # App shell, routing
│   │   ├── state.js      # Reactive state
│   │   ├── header.js     # Header component
│   │   └── views/        # Page views
│   │       ├── home.js
│   │       ├── send.js
│   │       ├── receive.js
│   │       ├── convert.js
│   │       ├── addressbook.js
│   │       ├── options.js
│   │       ├── txDetails.js
│   │       ├── locked.js
│   │       └── onboarding.js
│   ├── components/       # Reusable components
│   ├── notification/     # Approval popup
│   └── lib/              # UI utilities
│
├── shared/               # Platform-agnostic core
│   ├── walletEngine.js   # Main engine (1700+ lines)
│   ├── vault.js          # Secret storage
│   ├── crypto.js         # PBKDF2 + AES-GCM
│   ├── shieldedStore.js  # Phoenix note cache
│   ├── settings.js       # User preferences
│   ├── permissions.js    # dApp permissions
│   ├── txDefaults.js     # Gas defaults
│   ├── constants.js      # Enums, magic values
│   ├── chain.js          # Chain ID utilities
│   ├── network.js        # Network helpers
│   ├── errors.js         # Error codes
│   └── ...
│
├── platform/             # Platform abstraction
│   ├── runtime.js        # Platform detection
│   ├── storage.js        # Storage abstraction
│   └── assets.js         # Asset URLs
│
└── wallet/               # Message bus
    ├── bus.js            # Extension bus
    └── localBus.js       # Tauri in-process bus
```

---

## Platform Abstraction

### Runtime Detection

```js
// src/platform/runtime.js
export function isExtension() {
  return typeof chrome !== "undefined" && chrome.runtime?.id;
}

export function isTauri() {
  return "__TAURI__" in window;
}
```

### Storage

| Platform | Implementation |
|----------|----------------|
| Extension | `chrome.storage.local` |
| Tauri | `@tauri-apps/plugin-store` |
| Web (dev) | `localStorage` |

### Secret Storage

| Platform | Implementation |
|----------|----------------|
| Extension | PBKDF2 + AES-GCM-256 → chrome.storage |
| Tauri | Stronghold plugin with Argon2 |

---

## Extension Architecture

### Service Worker Limitations

Chrome MV3 service workers cannot:
- Access DOM APIs
- Use WebCrypto for certain operations
- Maintain long-running connections reliably

**Solution**: Offscreen document.

### Offscreen Document

The wallet engine runs in `offscreen.html`, a hidden DOM context:

```js
// background/offscreen.js
async function engineCall(method, params) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({
    type: "DUSK_ENGINE_CALL",
    method,
    params,
  });
}
```

The offscreen document (`src/offscreen.js`) receives these messages and calls the wallet engine directly.

### Firefox Engine Page (MV3)

Firefox does not support the offscreen document API. The Firefox build hosts the engine in
`engine.html` (a hidden extension page) and reuses the same `DUSK_ENGINE_CALL` message protocol.

### Message Flow

```
Content Script              Service Worker              Offscreen
     │                           │                          │
     │ DUSK_RPC_REQUEST          │                          │
     ├──────────────────────────►│                          │
     │                           │ DUSK_ENGINE_CALL         │
     │                           ├─────────────────────────►│
     │                           │                          │
     │                           │◄─────────────────────────┤
     │◄──────────────────────────┤                          │
     │                           │                          │
```

---

## Tauri Architecture

This section describes the intended native-host integration layer. The public repository
currently ships the browser-extension implementation plus the shared abstractions that a
native wrapper would use.

### Simplified Flow

Tauri doesn't need an offscreen document — everything runs in the same renderer process:

```js
// wallet/localBus.js
export async function localSend(message) {
  // Direct call to wallet engine
  if (message?.type === "DUSK_UI_SEND_TX") {
    const result = await sendTransaction(message.params);
    return { ok: true, result };
  }
}
```

### Native Plugins

| Plugin | Purpose |
|--------|---------|
| `plugin-store` | Persistent key-value storage |
| `plugin-stronghold` | Encrypted secret vault |
| `plugin-fs` | File system (for Argon2 salt) |

---

## Wallet Engine

The core logic lives in `src/shared/walletEngine.js` (~1700 lines).

### State Management

```js
const state = {
  unlocked: false,
  profiles: [],           // HD-derived public profiles
  signers: new Map(),     // ProfileSigner per profile, this unlock only
  currentIndex: 0,        // Active account index
  network: null,          // w3sper Network instance
  bookkeeper: null,       // w3sper Bookkeeper
  treasury: null,         // Balance queries
  shielded: {             // Phoenix state
    status: {},
    syncer: null,
  },
};
```

### Key Functions

| Function | Purpose |
|----------|---------|
| `unlockWithMnemonic()` | Derive keys, initialize engine |
| `lock()` | Clear sensitive state, dispose the signers |
| `getPublicBalance()` | Query public account balance |
| `getShieldedBalance()` | Query Phoenix balance |
| `sendTransaction()` | Build and submit transactions |
| `getCachedGasPrice()` | Fetch gas prices (30s cache) |

### w3sper Integration

The wallet uses `@dusk/w3sper` for blockchain operations:

```js
import { Network, Bookkeeper, ProfileGenerator } from "@dusk/w3sper";

// Network connection
state.network = new Network(new URL(nodeUrl));
await state.network.connect();

// Public balance queries
state.bookkeeper = new Bookkeeper(treasury);
const balance = await state.bookkeeper.balance(profile.account);

// What needs the profile's keys (transactions, shielded balances, the
// ownership scan, typed data) takes its signer: issued once per unlock from
// the profile generator, disposed on lock or another wallet (signerOf).
const signer = await signerOf(profile);
const shielded = await state.bookkeeper.balance(signer);
const tx = state.bookkeeper.as(signer).transfer(amount).to(recipient);
// Checked by the node (preverify), then handed over: each step only while
// the same unlock lasts, W3sper's wait for the node's rules as it hands the
// transaction over included (sayRefusalsPlainly, guardTransactionRules).
const result = await state.network.execute(tx);
```

---

## dApp Provider

### Injection

The provider is injected into web pages via content script and announced through discovery events:

```js
window.addEventListener("dusk:announceProvider", (event) => {
  const { info, provider } = event.detail;
});

window.dispatchEvent(new Event("dusk:requestProvider"));
```

### RPC Methods

| Method | Description |
|--------|-------------|
| `dusk_getCapabilities` | Get supported methods/limits |
| `dusk_requestProfiles` | Request profile connection |
| `dusk_profiles` | Get connected profile fields |
| `dusk_requestShieldedAddress` | Request or upgrade shielded receive address access |
| `dusk_chainId` | Get current chain ID |
| `dusk_switchNetwork` | Switch networks |
| `dusk_getPublicBalance` | Get balance |
| `dusk_estimateGas` | Get gas prices |
| `dusk_sendTransaction` | Send transaction |
| `dusk_watchAsset` | Track a token or NFT in the wallet |
| `dusk_signMessage` | Sign an off-chain message |
| `dusk_signTypedData` | Sign structured typed data the wallet renders |
| `dusk_signAuth` | Sign a login/auth envelope |
| `dusk_disconnect` | Revoke permission |
| `dusk_openPaymentLink` | Open Send, filled in, with a web wallet's own request link |

See [provider-api.md](provider-api.md) for full documentation.

---

## Data Storage

### Settings

```js
// Stored in platform storage
{
  nodeUrl: "https://nodes.dusk.network",
  proverUrl: "",
  archiverUrl: "",
  autoLockMinutes: 5,
  // ...
}
```

### Vault (Encrypted Mnemonics)

One password unlocks every recovery phrase on the device. Each phrase is
sealed on its own, with an IV of its own, under the same password and the same
parameters (PBKDF2-SHA-256, 900,000 iterations, AES-GCM-256). A wallet added
reuses the salt of one already there, so an unlock derives the key once for
all of them; a new password gives them all one new salt:

```js
// Extension: chrome.storage.local
{
  dusk_vault_v2: {
    version: 2,
    wallets: [
      { id: "…", n: 1, data: "…", iv: "…", salt: "…", iterations: 900000 },
      { id: "…", n: 2, data: "…", iv: "…", salt: "…", iterations: 900000 },
    ],
  }
}
```

`n` is the wallet's number ("Wallet 2"), kept when another wallet goes. The
single-phrase vault from before (`dusk_vault_v1`) moves into `dusk_vault_v2`
on the first unlock with its password: its record is copied as it is, v2 is
read back and opened with the password, and only then is v1 removed. A move
cut short at any step leaves v1 or v2 holding the phrase, and the next unlock
finishes it. The desktop build keeps one Stronghold key per wallet.

While unlocked, the engine holds every phrase the password opened, so a switch
of wallet needs no password; a lock clears them all. Names, and the accounts
the switcher shows for each wallet, live in `dusk_wallets_v1` (no secrets).

### Shielded Notes (IndexedDB)

```js
// Database: dusk_shielded_<network>_<walletId>
// Object stores per account index
{
  notes: [...],          // Phoenix notes
  nullifiers: [...],     // Spent note markers
  checkpoint: 12345,     // Sync height
}
```

### Permissions

```js
// dusk_permissions_v2: per wallet (its first public account), then per origin
{
  "2Z8m...": {
    "https://dapp.example.com": {
      profileId: "account:0:2Z8m...",
      accountIndex: 0,
      grants: { publicAccount: true, shieldedReceiveAddress: false },
      connectedAt: 1706400000000,
      updatedAt: 1706400000000,
    }
  }
}
```

A site sees only the wallet unlocked now, and only when it's connected to it.
Connections from before (`dusk_permissions_v1`) move under the wallet whose
profile they name. The transaction list and the deposits' arrivals on DuskEVM
are kept per wallet too.

---

## Transaction Flow

### 1. User Initiates

```
UI (send.js) → DUSK_UI_SEND_TX → background/index.js
```

### 2. Apply Defaults

```js
const gasData = await getCachedGasPrice();
const params = applyTxDefaults(rawParams, { dynamicPrice: gasData.median });
```

### 3. Build Transaction

```js
// walletEngine.js
const tx = state.bookkeeper
  .as(profile)
  .transfer(amount)
  .to(recipient)
  .memo(memo)
  .gas(gas);
```

### 4. Execute

```js
const result = await state.network.execute(tx);
// { hash: "abc...", nonce: 42 }
```

### 5. Track Execution

```js
// Fire-and-forget: watch for EXECUTED event
watchTxExecuted(result.hash);
```

---

## Security Considerations

See [SECURITY.md](SECURITY.md) for the full threat model.

Key points:
- Mnemonic encrypted with PBKDF2 + AES-GCM
- Auto-lock after configurable timeout
- Origin-based dApp permissions
- No analytics or tracking

---

## Testing

```bash
npm run test           # Run tests
```

Tests use Vitest and live alongside source files (`*.test.js`).

---

## Build System

### Extension

```bash
npm run build          # Production build → dist/
npm run dev            # Development with watch
```

Uses Vite for bundling with separate configs:
- `vite.config.js` — Extension
- `vite.tauri.config.js` — WebView-oriented frontend build kept alongside the shared runtime
