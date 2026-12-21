# AI Agent Context

> Guidelines for AI coding agents (GitHub Copilot, Claude, Cursor, etc.) working on this codebase.

## Project Overview

**Dusk Wallet** is a self-custody cryptocurrency wallet for the Dusk blockchain. It runs as:

- **Chrome/Firefox Extension** (MV3) — Primary platform
- **Desktop app** (Tauri) — Windows, macOS, Linux
- **Mobile app** (Tauri) — Android, iOS

Key characteristics:
- Mnemonic never leaves device, encrypted at rest
- Supports public (Moonlight) and shielded (Phoenix) accounts
- dApp connectivity via MetaMask-style provider API
- Zero analytics, no remote calls except blockchain nodes

---

## Architecture Overview

```
src/
├── background/           # Extension service worker
│   ├── index.js          # Entry point, message routing, auto-lock
│   ├── rpc.js            # dApp RPC handler (dusk_* methods)
│   ├── offscreen.js      # Bridge to offscreen document
│   ├── pending.js        # Approval queue for dApp requests
│   ├── dappEvents.js     # profilesChanged, chainChanged events
│   └── txNotify.js       # Transaction notifications
│
├── ui/
│   ├── popup/            # Main wallet UI
│   │   ├── app.js        # Preact app, routing, global state
│   │   ├── views/        # Page components (home, send, receive...)
│   │   └── state.js      # Reactive state management
│   ├── components/       # Reusable UI components
│   ├── notification/     # Transaction approval popup
│   └── lib/              # UI utilities (clipboard, strings)
│
├── shared/               # Platform-agnostic core logic
│   ├── walletEngine.js   # w3sper integration, tx building (1700+ lines)
│   ├── vault.js          # Mnemonic encryption/decryption
│   ├── shieldedStore.js  # IndexedDB for Phoenix notes
│   ├── txDefaults.js     # Gas defaults, tx param helpers
│   ├── constants.js      # TX_KIND enum, magic values
│   ├── permissions.js    # Origin-based dApp permissions
│   ├── settings.js       # User settings persistence
│   └── ...               # Network, chain, crypto, errors
│
├── platform/             # Platform abstraction layer
│   ├── runtime.js        # Detect extension vs Tauri vs web
│   ├── storage.js        # chrome.storage / tauri-store / localStorage
│   └── assets.js         # Asset URL resolution
│
└── wallet/
    ├── bus.js            # Extension message bus
    └── localBus.js       # In-process bus for Tauri
```

---

## Message Flow

### Extension (Chrome/Firefox)

```
dApp page
    ↓ window.dusk.request()
contentScript.js
    ↓ chrome.runtime.sendMessage
background/rpc.js
    ↓ engineCall()
background/offscreen.js
    ↓ chrome.runtime.sendMessage
offscreen.html (offscreen document)
    ↓ direct call
shared/walletEngine.js
```

For user approvals:
```
background/rpc.js
    ↓ requestUserApproval()
background/pending.js
    ↓ chrome.windows.create
notification.html
    ↓ user clicks approve/reject
background/pending.js → resolves promise
```

### Tauri (Desktop/Mobile)

```
UI (popup/app.js)
    ↓ send()
wallet/localBus.js
    ↓ direct call
shared/walletEngine.js
```

No offscreen document needed — engine runs in the same process.

---

## Key Patterns

### Gas Handling

Cerberus defaults and client-side floors come from `@dusk-network/primitives` for native operations and wallet-initiated Sozu calls. The wallet keeps its own contract and shielded staking limits. The fallback price is 1 LUX per gas.

| Operation | Default gas | Minimum gas |
|---|---:|---:|
| Public transfer | 8,000,000 | 5,500,000 |
| Shielded transfer or unshield | 50,000,000 | 35,000,000 |
| Shield | 70,000,000 | 45,000,000 |
| Public stake | 80,000,000 | 50,000,000 |
| Public unstake | 80,000,000 | 55,000,000 |
| Public reward withdrawal | 80,000,000 | 60,000,000 |
| Sozu stake | 35,000,000 | 18,000,000 |
| Sozu unstake | 60,000,000 | 20,000,000 |
| Public contract call | 500,000,000 | — |
| Shielded contract call or shielded staking | 500,000,000 | 100,000,000 |

```js
// Primitives prices the eligible fee summary, with older node fallbacks.
const livePrice = defaultGasPriceOf(await getCachedGasPrice()).price;

// Merge: user params > dynamic price > static default
const finalParams = applyTxDefaults(params, { dynamicPrice: livePrice.toString() });
```

### Vault / Secret Storage

| Platform | Method |
|----------|--------|
| Extension | PBKDF2 (900k iter) + AES-GCM-256 → chrome.storage.local |
| Tauri | Stronghold plugin with Argon2 salt file |

### Error Handling

```js
import { ERROR_CODES, rpcError } from "../shared/errors.js";

// For dApp-facing errors:
throw rpcError(ERROR_CODES.UNAUTHORIZED, "Wallet locked");

// For internal errors, serialize before message passing:
sendResponse({ error: serializeError(err) });
```

### Public Bundle Dependency Hygiene

Keep the public extension dependency surface small, especially for `contentScript.js`
and `inpage.js`. Avoid broad Node compatibility layers and Browserify-style
polyfills in shipped Chrome/Firefox artifacts unless a concrete package
requirement is proven and documented in the relevant Vite config.

Prefer browser-native APIs such as WebCrypto, `fetch`, `URL`, `TextEncoder`, and
`TextDecoder`. If a runtime shim is required, keep it as narrow as possible.

Do not import `@dusk/w3sper`, `@jsr/dusk__exu`, or wallet-engine modules into
the MV3 background service worker. Keep w3sper/exu in offscreen, engine-page, or
UI contexts because the exu sandbox uses Blob worker URLs that are not available
in extension service workers.

Wallet-initiated transfers must include explicit `privacy: "public"` or
`privacy: "shielded"` before calling `dusk_sendTransaction`; dApp-initiated
transfers already require this field at the provider boundary.

---

## Conventions

| Convention | Format | Example |
|------------|--------|---------|
| Transaction kinds | lowercase string | `transfer`, `shield`, `unshield`, `contract_call` |
| Chain IDs | CAIP-2 `dusk:<id>` | `"dusk:1"` (mainnet), `"dusk:2"` (testnet) |
| Amounts | LUX string (u64) | `"1000000000"` = 1 DUSK |
| Addresses | Base58 | Account: `"2Z8m..."`, Shielded: `"4Kp9..."` |
| Gas | object or null | `{ limit: "8000000", price: "1" }` or `null` (auto) |

### File Naming

- Source: `camelCase.js`
- Tests: `camelCase.test.js` (alongside source)
- Components: `PascalCase.js`

---

## Common Tasks

### Add a new RPC method

1. **Handler**: Add case in `src/background/rpc.js` (`handleRpc` switch)
2. **Engine**: If needs wallet logic, add handler in `src/offscreen.js`
3. **Logic**: Add function in `src/shared/walletEngine.js`
4. **Docs**: Update `docs/provider-api.md`
5. **Test**: Add test case

### Add a new transaction type

1. **Constant**: Add to `TX_KIND` in `src/shared/constants.js`
2. **Defaults**: Add gas defaults in `src/shared/txDefaults.js`
3. **Handler**: Add case in `walletEngine.sendTransaction()`
4. **Tests**: Update `txDefaults.test.js` and `constants.test.js`

### Add a new UI view

1. Create `src/ui/popup/views/myview.js`
2. Export render function: `export function MyView(props) { ... }`
3. Add its route to `SCREENS` in `src/ui/popup/app.js`
4. Add navigation link if needed

### Add a new setting

1. Add default in `src/shared/settings.js` (`DEFAULT_SETTINGS`)
2. Add UI in `src/ui/popup/views/options.js`
3. Use via `getSettings()` / `setSettings()`

---

## External Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| `@dusk/w3sper` | ^1.4.0 | Dusk SDK (Network, Bookkeeper, ProfileGenerator) |
| `@scure/bip39` | 1.6.0 | Mnemonic generation/validation (English wordlist only) |
| `preact` | (via HTM) | UI framework |
| `qrcode-generator` | ^2.0.4 | QR code generation |
| `jsqr` | ^1.4.0 | QR code scanning (loaded when a scan opens) |

### Tauri Plugins

| Plugin | Purpose |
|--------|---------|
| `@tauri-apps/plugin-store` | Persistent storage |
| `@tauri-apps/plugin-stronghold` | Encrypted secret storage |
| `@tauri-apps/plugin-fs` | File system access |
| `@tauri-apps/plugin-opener` | Links open in the phone's or computer's browser |
| `@tauri-apps/plugin-deep-link` | `dusk:` payment links open the app's Send |

---

## Important Gotchas

1. **Offscreen document**: The wallet engine runs in `offscreen.html`, not the service worker, because w3sper needs DOM APIs.

2. **BigInt serialization**: Always convert BigInt to string before message passing:
   ```js
   // ❌ Breaks
   sendResponse({ value: 123n });
   // ✅ Works
   sendResponse({ value: "123" });
   ```

3. **Shielded sync required**: Phoenix (shielded) notes must be synced before spending. Check `getShieldedStatus()` before shielded transactions.

4. **Gas completeness**: Gas sent to the engine has both `limit` AND `price`, or neither (null = auto). A dApp may send `{ limit }` alone: `rpc.js` fills the node's gas price before the approval. A price without a limit is invalid.

5. **Pending shielded spends**: `waitTxExecuted` timeout/errors are not transaction failures. Phoenix txs can remain in a node mempool after the wallet watcher times out, so keep them pending/unknown unless an executed event reports an error or a deliberate pending-clear path is used. See `docs/investigations/phoenix-tx-lifecycle.md`.

6. **BLS signatures**: Dusk uses BLS12-381 signatures. Hardware wallets (Ledger/Trezor) don't support this, so HW wallet integration isn't possible.

7. **Firefox offscreen**: Firefox MV3 doesn't support offscreen documents. The Firefox build hosts the engine in `engine.html` (hidden extension page) instead.

---

## Testing

```bash
# Run all tests
npm run test

# Watch mode
npm run test -- --watch
```

Tests live alongside source files (`*.test.js`). Use Vitest.

---

## Useful Links

| Resource | URL |
|----------|-----|
| Provider API | [docs/provider-api.md](provider-api.md) |
| Roadmap | [docs/ROADMAP.md](ROADMAP.md) |
| Architecture | [docs/ARCHITECTURE.md](ARCHITECTURE.md) |
| Security | [docs/SECURITY.md](SECURITY.md) |
| Dusk Docs | https://docs.dusk.network |
| w3sper SDK | https://github.com/dusk-network/w3sper |

---

## Quick Reference

```js
// Get current settings
import { getSettings, setSettings } from "./shared/settings.js";
const settings = await getSettings();

// Check wallet state
import { isUnlocked, getAccounts } from "./shared/walletEngine.js";
if (isUnlocked()) {
  const accounts = getAccounts();
}

// Send transaction
import { sendTransaction } from "./shared/walletEngine.js";
const result = await sendTransaction({
  kind: "transfer",
  to: "2Z8m...",
  amount: "1000000000",
  gas: { limit: "8000000", price: "1" }
});

// Cached fee inputs are { summary }, { mempool } on legacy nodes, or {} if unavailable.
import { defaultGasPriceOf } from "./shared/txDefaults.js";
import { getCachedGasPrice } from "./shared/walletEngine.js";
const { price, busy } = defaultGasPriceOf(await getCachedGasPrice());
```
