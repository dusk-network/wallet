# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added standalone web build target (`npm run build:web`, `npm run dev:web`, `npm run preview:web`, `vite.web.config.js`) with configurable `DUSK_WEB_BASE` subpath support, explicit web runtime asset filtering (excluding extension manifests, HTML shells, and prod sourcemaps), `@tauri-apps/*` bundle stubbing, strict CSP/COOP preview headers, and web anti-framing protection (#235).
- Added standalone web multi-tab safety (`src/web/session.js`, `localBus.js`), enforcing single-active-tab unlocked ownership via Web Locks + `localStorage` lease epoch + `BroadcastChannel`/`storage` coordination, synchronous `pagehide` key/DOM teardown, cross-tab revocation notices, runtime-wide write fencing for `TXS`/`WAITING_SENDS` and IndexedDB shielded reset-epoch fencing, stale-Restore and stale-Reset vault revision checks, pre-verify/pre-propagate ownership fencing, and Moonlight pending-nonce handoff (#235).
- Added standalone web URL routing, browser Back/Forward history (`src/web/routes.js`, `src/web/history.js`), static per-route `index.html` copies in `dist-web/`, and direct + wrapped payment-link support (`src/web/paymentLink.js`, `/dashboard/send?to=...` and `?link=dusk:...`) with immediate parameter stripping and tab-local intent expiry (#235).

### Changed

- Recalibrated native transfer, shield, unshield, staking, reward withdrawal, and Sozu gas defaults and floors for Cerberus using `@dusk-network/primitives@0.2.0` (`8M`/`5.5M` public transfer, `50M`/`35M` shielded transfer and unshield, `70M`/`45M` shield, `80M` public stake/unstake/reward withdrawal with `50M`/`55M`/`60M` floors, and `35M`/`18M` + `60M`/`20M` for Sozu).
- Estimate fees from all eligible transactions and the node's block limits for count, gas and bytes. Older nodes still use the mempool query.
- Use structured node replies to explain rejected transactions. Keep the nonce reserved when delivery is uncertain.
- Loaded the web wallet's local backend separately from the Connect window and deferred loading the bridge arrival code until a transfer needs it.
- Named the web wallet's contract worker by its content, so browsers keep it rather than ask for it on every read.
- Opened Home, Activity, Staking and Contacts at once from what's read already, and read them again behind.
- Loaded the wallet core as the web's and the app's unlock form shows, and their backend alongside the page.
- Stopped asking a node without a fee summary for it on every read; it's asked again after 10 minutes.
- Moved Testnet's bridge from the paused Sepolia route to the BSC test chain, with its 0.1 DUSK fee, as `@dusk-network/networks` lists it.
- Refused payment links whose shielded address isn't a valid key, as public accounts' already were.
- Moved to the TypeScript core packages (`@dusk-network/primitives`, `provider-wire`, `contracts`, `protocols`, `networks` 0.6.0) for the Connect wire, Dusk names, Sozu reads and payment links.
- Read a payment link pasted in Send only on its own: a shared request's whole message is refused with "Paste the payment link alone".

### Removed

- Removed the `@dusk-network/app-core` dependency. The wallet now imports directly from `@dusk-network/primitives` and `@dusk-network/protocols`.
- Removed the wallet's own copy of the Connect wire protocol.
- Removed the Sozu pool data driver.

### Security

- Fenced send and resend commands against lock/reopen and engine-reload races across web, extension, and Tauri by capturing status/session synchronously before pre-command awaits (`localBus.js`), preserving unlock/host generations across `engineBridge.js`, and enforcing them in `sendCommands.js` and `walletEngine.js` `rebroadcastTx()`, plus web session-ownership fencing on send-password commands (`localBus.js`).
- Validated public Moonlight recipients with `isAccount()` (and normalized recipient whitespace once before approval) on both `transfer` and explicit `contract_call` requests in `dappRpc.js` and `walletEngine.js`, and removed `@dusk/w3sper` imports from `src/ui/` modules so popup and background bundles contain zero `w3sper`/`wallet_core` code.
- Refused shielded recipients that aren't valid keys in Send, Contacts (including resolved `.dusk` names), a site's `transfer` and `contract_call`, and the engine.
- Kept a site's send in the extension's Activity before the engine propagates it (after the node has pre-verified it), as the web wallet's Connect window already did: public Moonlight sends record hash, account, nonce, and signed bytes, and shielded Phoenix sends record hash and request details without signed bytes. The engine (Chrome's offscreen document, Firefox's engine page) asks the background with a one-off ID (`DUSK_ENGINE_PRE_PROPAGATE`) and propagates nothing unless the answer is `{ ok: true }`. A refused send drops only the record that attempt created, a submitted send upgrades cleanly (preserving its nonce on the web too), and one whose answer was lost or whose engine page closed stays to be reconciled (`rpc.js`, `runtime.js`, `dappRpc.js`).
- Bound each extension engine call to one engine instance: every engine page load picks a random ID reported in `DUSK_ENGINE_READY` and `DUSK_ENGINE_PING`; the background addresses each `DUSK_ENGINE_CALL` to the bound engine (remembering Firefox's engine tab in session storage across background suspension, waking Chrome's offscreen bind immediately on `DUSK_ENGINE_READY`, re-checking host generation and re-applying `engine_config` across idempotent retries when the engine is replaced, and distinguishing Chrome's offscreen document from open `offscreen.html` tabs via `tabsQuery` plus single-document catch in the Chrome 109–113 `clients.matchAll` fallback). Non-bound copies ignore calls except `engine_lock` (which locks every surviving engine silently so no duplicate tab stays unlocked), and `DUSK_ENGINE_PRE_PROPAGATE` is accepted only when `fromEnginePage` matches this extension's `offscreen.html`/`engine.html` path and the message names the bound engine instance (`engineBridge.js`, `enginePage.js`, `offscreen.js`, `runtime.js`, `rpc.js`).
- Owned pre-propagate site records by attempt (`prePropagateAttemptId`, set only when creating a brand-new record; an existing unresolved, submitted, or terminal record is never merged with speculative `unknown`/`signedTx` fields, and `prePropagateAttemptId` clears once submitted). A refusal drops only that attempt's own `unknown`/`unsent` record across both extension and web Connect (`txStore.js`, `dappRpc.js`).
- Fenced node reconciliation look-ups and watcher timeouts (`DUSK_TX_UNKNOWN`) against in-flight pre-propagate sends and dropped records (`existingOnly: true`, matching status/attempt, and in-memory in-flight mark), while keeping authoritative `DUSK_TX_EXECUTED` writes able to record early terminal outcomes ahead of personal Send `putTxMeta` (`txReconcile.js`, `txStore.js`).
- Re-armed the 500ms confirmation click guard (`clickGuard.js`) on window `focus`, `pageshow`, `resize`, `visualViewport` `resize`, and `visibilitychange` (returning to visible), and guarded against mouse/touch/Space press-and-hold gestures started inside the cooldown and held-Enter key repeats, while preserving Enter-to-submit from password, MAX-acknowledgement, and gas fields.
- Stopped truncating long site hostnames in approval chips (`.ap-site__host`), the popup site bar (`.site-bar-origin`), and the connected-sites list (`.settings-site__host`), preferring clean wraps at label and port boundaries (`<wbr>`) with top-aligned status dots so lookalike subdomains never hide or split the registrable domain unnecessarily.
- Visually emphasized the registrable domain (`eTLD+1`) over muted subdomains and ports across approval chips, the popup site bar, and connected-sites rows using `tldts`, and added an explicit Punycode (`xn--`) warning callout on approval screens.

### Fixed

- Redirected the site root to `/wallet/` and identified Dusk Wallet in search results and link previews with web-specific icons and metadata.

- Kept a pending or queued transaction's nonce reserved and detected consecutive pending sends even beyond the first 100 mempool entries by querying `mempoolTx(hash)` directly and reading `next_nonce` from account status.
- Showed a token's amount on its Review's button as above it where a dot groups thousands: 1234 tokens read "1,234" in German.
- Kept what's with Sozu as read after a stake or an unstake, rather than as an older read that came in later had it.
- Showed the shielded balance as soon as its sync ends on the web and in the app, rather than "reading…" for up to half a minute, and said when that sync failed.
- Drew the web wallet's bridge and migration links as its other text links, tall enough to tap.
- Said a profile was selected, in Settings and for a site, only once the wallet has switched, and why when it hasn't.
- Said what to check when a token or an NFT can't be read as it's added, rather than the node's "Internal server error".
- Filled in a payment link for another network once the wallet switches to it, and stopped saying a refused link was filled in.

## [0.4.1] - 2026-11-24

### Changed

- Showed amounts inside sends, stakes and other flows while balances are hidden, from the form and what Max fills in to Review and Sent, and in a site's approval window; they stay hidden where you browse.

### Fixed

- Dropped a payment's amount from the Android app's notice of it as balances are hidden while it's on its way, and put it back as they're shown.
- Kept Tokens and NFTs' error on the screen when the token list can't be read, alone where nothing was read before, and on a token's or an NFT's page too, asking for it again 30 seconds on, or at once on another wallet, network or profile and as a token or an NFT is added or removed, rather than hundreds of times a second as the screen was drawn again.
- Asked for a token's balance once while it's being read, rather than again each time the screen was drawn before its answer came.
- Kept an amount being typed on a phone in view above the keyboard with its error or its question of how it reads, the question's buttons first where the keyboard leaves no room for all, in Send, Shield, Staking and Receive's request, and a memo with its error, rather than taking the page on to the button below and the field out of view; a warning said as a field is typed in still goes above the keyboard with its button.
- Lined the top bar's logo and its last button up with the content's edges, in the popup, the full view, the Android app and a site's request, with the popup's 16 px margins on a phone; and made the network's pill as tall as the profile's chip beside it.
- Put the Android app's Review bar at the bottom of the screen, Confirm above the navigation bar, rather than floating over the details, and kept the app inside a phone's cutout and navigation bar turned sideways, its toasts too.
- Kept the profile menu inside the window once a .dusk name comes in after it opens, and inside a phone's cutout and navigation bar.
- Set the Android app's four Receive buttons two by two, the dot beside the network's name in the full view's sidebar, Receive and Send at one height at the head of its dashboard, and Unstake from Sozu apart from the figures and buttons over it.
- Read the tokens and NFTs a profile with no DUSK and no activity yet watches, and showed them on Home in place of Get your first DUSK, which shows once they're read and there are none; while they're read, or where they can't be, Tokens and NFTs says so.
- Asked again for a token balance that couldn't be read once a read's pause is over, rather than at every draw, and kept a balance read before a send from coming back after it while the token list is read again.
- Gave the Android app's top bar's room to a field typed in with the phone on its side, as the popup's does, so an amount's question and its answers show whole above the keyboard, and brought the top bar back once the keyboard's put away, also in a window shorter than the phone's screen or made shorter in a split screen.
- Kept the profile menu's last items above a phone's navigation bar in the Android app where the phone reports no room for it, at any width, and gave each profile's Copy a finger's size on a touch screen.

## [0.4.0] - 2026-11-21

### Added

- Suggested the recovery words that start with what's typed, from the wallet's own list, under the box being typed in on Import, Restore, Add wallet and Check your recovery words, a tap, Enter or Tab taking one, and marked letters that start no word at once with Not a recovery word.
- Check your recovery words: right after a wallet's words are shown, three of them asked for at random, with Check and Skip for now, and in Settings, behind the password, in the extension and the Android app; a wrong answer shows no word, saying only that they don't match, with Try again and Show my recovery words.
- Notices in the Android app for money that comes in while it's in the background or closed, saying how much and from whom and opening that payment, with Tell me when money comes in in Settings to turn them off; they can take up to about 15 minutes.
- Opened the testnet web wallet's request links in the Android app where it's installed, as Android App Links, once the web wallet serves the file that names the app.
- Said what a request asks comes to in your currency on mainnet, with the price's time, as it's made and in Receive's list, and what an amount comes to on Send and Review; the link stays in DUSK.
- Added the recovery phrase and Change password to the Android app's Settings, each behind the password.
- Let a fingerprint answer the password on big sends and before Reset in the Android app.
- Looked a send up with the Android app in the background, for its notice once the app is left.
- Added Tell me when it arrives to Sent on a phone, the only place the wallet asks for notices; a no stays a no.
- Added Immediately to Auto-lock in the Android app, which locks it as you leave it.
- Added fingerprint unlock to the Android app, offered with a new password and in Settings, with the password as the fallback.
- Gave the Android app Dusk's icon, in the launcher and on its splash.
- Brought back the app for Android and desktop (Tauri), in `apps/tauri`.
- Opened `dusk:` payment links in the Android app's Send, filled in.
- Shared an address or a request from the Android app through the phone's share sheet.
- Declared Firefox for Android, from version 142, so the add-on can be listed for phones.
- Added a record per site to Settings' Connected sites: when it was last used, what it asked for and how you answered, also once it's disconnected, with Forget.
- Added connections that end after 1, 7 or 30 days, for each site and for new sites.
- Added an optional password on any send above an amount you choose, in Settings, off by default: the wallet's own sends and a site's, checked against the vault.
- Showed a Sozu stake's position on Liquid staking: put in, taken out, worth now, deposit fees and rewards so far.
- Said what an amount brings in a year with Sozu as it's typed, and one line of what the rate is made of under it.
- Showed one ledger in a bridge transfer's details, to the last lux: sent, bridge fee, network fee and what arrives.
- Showed what a migration to Dusk paid on BNB Smart Chain or Ethereum in its payout's details, its approval too, to the wei, and put those fees in the export where the migration came from an EVM address this profile bridged DUSK to.
- Offered the extension's Send, filled in, on the web wallet's Send page opened from a request link.
- Added `dusk_openPaymentLink`, for the web wallet's own button to open a request link in the extension's Send.
- Warned on Review when a payment repeats one you made moments ago, or one with the same memo.
- Listed the requests made in Receive, each Waiting, Paid, Check or Paid twice, with its payments to open.
- Added Copy link to each request in Receive.
- Added Copy app link beside Share in the Android app's Receive, for the dusk: link that opens the app's Send.
- Showed staking rewards by calendar year on Staking: native rewards claimed, and what Sozu's unstakes earned.
- Added a search to Activity: by name, address, memo, transaction ID or amount.
- Gave the export's values in the currency of the browser's region where CoinGecko prices DUSK in it, as Singapore dollars, and in US dollars elsewhere.
- Made a release's zips rebuild byte for byte from its tag, with their SHA-256 in the release notes.
- Added more than one recovery phrase, all unlocked with one password: Add wallet creates or imports another, says which wallet it becomes, and refuses one that's already here.
- Grouped the profile switcher by wallet, as Wallet 1 and Wallet 2, and switched to another wallet's profile without the password.
- Named the open wallet under the profile in the header, and beside it on Reviews and site requests, when there's more than one wallet.
- Added Wallets to Settings, to rename a wallet or remove it with the password.
- Added Change password to Settings, for every wallet here.
- Named the wallet of each site in Settings' Connected sites when there's more than one wallet.
- Added a Bridge filter to Activity, which now holds bridge transfers instead of Sent and Received.
- Said when a deposit to DuskEVM arrived, and added View in DuskEVM explorer to its details.
- Said Arrived on a deposit to DuskEVM once it's there, and linked its transaction on DuskEVM's explorer.
- Offered alice.dusk for a recipient typed as alice or alice.dusk.
- Linked Dusk's Terms of use and Privacy policy in Settings, under About.
- Said about what each way of staking pays a year, beside the choice: native staking across the network lately, and Sozu after its fee.
- Warned about a recipient listed as compromised or a scam, on Send and in a site's request, and sent it nothing.
- Added Activity to the full view's sidebar.
- Added Forgot your password? to the unlock screen: a restore from the recovery phrase that keeps the same wallet's contacts.
- Showed Sozu's fees on Liquid staking as its contract has them: its share of rewards, the deposit fee and no fee to unstake.
- Showed Sozu's deposit fee on each stake as it's typed and on Review, and took it off what the stake gets.
- Turned staking with Sozu off while Sozu has paused deposits or they can't be checked, and warned while its pool is synchronizing.
- Read Sozu's terms again before sending a stake, and showed them for another Confirm when they changed.
- Showed the 1 DUSK bridge fee and what arrives on BNB Smart Chain when paying the bridge's account, in its approval and on Send's Review.
- Said that the testnet bridge to Sepolia isn't running right now, in its approval and on Send's Review.
- Added Export to Activity: the rows listed as a CSV file with the web wallet's columns, your contact names only when asked.
- Showed a site's payment to the bridge's account as a bridge to BNB Smart Chain, or Ethereum (Sepolia) on Testnet, with the memo as the recipient there, and a warning when the memo isn't an address there.
- Said at the top of a test network, in the popup, the full view and site approvals, that test DUSK has no value.
- Read the DuskEVM bridge's deposit, prove and claim calls on Testnet in their approvals: amount and recipient, marked as a known bridge call.
- Accepted a gas limit without a price from sites, at the node's gas price.
- Added a Sent screen after Confirm that follows the transaction: Sending, Sent to the network, then Completed or Failed with the reason and the fee charged, with its ID, Copy and the Dusk explorer link.
- Showed the profile's full public history in Activity, including received transfers.
- Showed the profile's shielded history in Activity.
- Named Activity's counterparties by their verified `.dusk` names.
- Added day groups and All, Sent, Received and Staking filters to Activity's full list.
- Labelled DuskEVM bridge transfers in Activity.
- Suggested a close `.dusk` name from contacts and past transfers when a typed one isn't registered.
- Showed a pasted public account's verified `.dusk` name on Send.
- Named the profile that pays on Send's Review, and a contact by both its label and its verified name.
- Said on a public send's Review what everyone can see: the amount, the memo and your name.
- Saved contacts from `.dusk` names, keeping the name and checking it again before it's an hour old.
- Added a Disconnect for each connected site, and custom gas under Settings' Advanced.
- Showed a new wallet how to get its first DUSK, with Receive, instead of empty Tokens and NFTs.
- Added a spinner on the network pill while the wallet switches network.
- Added an eye button beside the total balance that hides every balance behind ••••; the choice is remembered. ([#130])
- Gave connected sites the profile's verified `.dusk` name, as `name`. ([#127])
- Showed the profile's verified `.dusk` name in the approval pop-ups. ([#127])
- Named the recipient of a site's transfer under its address: your profile, a saved contact, or its verified `.dusk` name. ([#127])
- Added sending to `.dusk` names on Mainnet and Testnet, to their public account or shielded address. ([#125])
- Showed each profile's verified `.dusk` name in the header, the profile switcher and Receive. ([#125])
- Added a warning when sending to your own account or address. ([#125])
- Showed on Review whether the transfer is visible on chain. ([#125])
- Added a full escaped typed-data request view alongside the bounded approval preview. ([#113])
- Displayed the installed extension version in Settings. ([#80])
- Added `dusk_signTypedData`, letting dApps request a signature over structured data the wallet renders — domain, primary type, and bounded, potentially truncated message previews with declared field types — instead of an opaque digest. The wallet injects the requesting origin into the digest and echoes it in the result. ([#22])

### Changed

- Said Confirming while a transaction goes through, between Sending and Completed: on Sent, in Activity, on its details, in its toast and on Home, with no word of blocks or the mempool. A transaction's block, block hash and finality are gone from its details, as is a stake's block height from Advanced.
- Said Send anyway, never Bridge, on a site's request to the bridge that pays nothing out: a route that isn't paying out now, a fee that takes it all, or a memo that's no address there. Reject stays first.
- Coloured a transaction the network dropped before it ran as failed in Activity and on its details, as its word, Failed, says.
- Cut the wallet's wording and busy screens to what each step needs: narration and repeats are gone, reference lines (transaction IDs, hashes, raw units, the IDs of contracts the network names, rate working) sit under Details, and what decides an action stays on the main view: the amount, from and to, the fee, every warning and status. Buttons say what they do and how much ("Send 0.1 DUSK", "Pay 1 DUSK", "Approve 10 stDUSK"), and every screen uses the same words: recovery phrase, account, Fee, contact, View in explorer, Waiting and Held for a payment that hasn't gone out, and Don't send to call one off. A recipient who isn't a contact, a spender the network doesn't name and a bridge payout address show in full, and the double-send warning names whom it was sent to. Rows a screen already implies are gone too: the wallet's name atop its own approval window, the network row under Details where the header shows it, a heading over a lone message, profile or button, and a line or row that repeats the amount or what arrives.
- Named how much and to whom in the Android app's notice of a payment waiting for the network, where the phone shows a notice whole, and said under Tell me when money comes in that Android checks about every 15 minutes.
- Showed on Review the whole memo an address that isn't a contact sent you, quoted and wrapped, in an amber warning with its sign, as the web wallet does.
- Dropped a Send left with Back, Leave this payment? asking first when anything's in it, rather than opening the next Send on it; one kept through a reload, a lock, the popup closing or the app closing says Your unfinished payment.
- Cleared the amount and memo a link or a kept Send filled in once another recipient is chosen.
- Said on Review what an address that isn't one of your contacts or profiles sent you: "This address sent you: “…” · not in your contacts."
- Named the request list's Copy link Copy request, which copies the request's words and link, as Share does.
- Brought This request was paid already into view as it opens, in the popup, the full tab and on a phone.
- Made Stay the main button in Leave this payment?, and Cancel in Import's Go back?, with Leave and Go back the quiet ones.
- Opened the payment's Review with Send it too, on a payment held as its account sent something else while it waited, rather than sending it at once, and made Send it too and Don't send the main buttons of its screen; Don't send and Cancel say Not sent. Nothing left your wallet., in no colour.
- Named what the account sent while a held payment waited, from the chain: how much, to whom, its memo and when, saying where it looks like this same payment, and read the history again as the hold comes.
- Hid recovery words shown in clear again the moment the page is hidden or loses the focus, on Import, Check your recovery words, a new wallet's words and the recovery phrase, until they're shown again; in Firefox for Android they show only while Hold to show words is held.
- Kept a payment a link filled in, and a Send or a request being typed, through a reload of the wallet's tab, the phone's Back still asking Leave this payment?; and stopped a pull down at the top of the wallet's pages reloading them in Firefox for Android.
- Held a payment that waited for the network where its account sent something else meanwhile, saying so with Send it too and Don't send, rather than sending it by itself.
- Went on to the next box with Enter in Check your recovery words, suggestions shown or not, and checked only once every box holds a word, a word taken with Enter in the last box being only taken.
- Made Try again the one button after a check of the recovery words that didn't match, with Show my recovery words a small link apart below it.
- Said Paid, or Paid twice, with when beside a paid request's Copy and Share, which ask on its card first, "This request was paid already, on …", with Copy anyway or Share anyway and Cancel; and asked the same before Receive's form gives out a request paid already, rather than a toast after.
- Named Receive's buttons by what they give, Copy address and Share address, Copy request and Share request, with a request's Copy and Share first while it's made, the address's below the form.
- Kept a payment that waited on Home as it went out, as Sent, till its block is in and the balance read after, rather than in neither Home nor Activity for a while.
- Had Import wallet's network picked already where it was picked on the setup screen, and on Testnet, still changeable there, and kept the form where it was as Testnet's band comes at the top.
- Showed a dash for a shielded balance that can't be read now, never 0 DUSK, on Home, its total and the Available of Send and Unshield.
- Said on Send when a payment link that waited behind the Android app's lock was opened, and kept such a link ten minutes, after which unlocking goes to Home.
- Said on the Android app's setup screen that a payment link that opened it is waiting, with Open in browser instead, and opened its Send once a wallet's set up or imported.
- Said the fee charged on Completed once the node answers again also where Home or Activity, opened meanwhile, had read the send's block.
- Said within about 10 seconds that the figures may be out of date once the node stops answering, asking it every 4 seconds as the web wallet does.
- Read Rewards by year again as soon as a stake or an unstake with Sozu goes through.
- Said in the Android app that a payment waiting for the network goes out once it's opened again, and that it'll be asked to be sent if Android closes the app first, and named a payment's memo in its notice that it arrived.
- Refused a pasted share message whose line says another amount, memo, network or name than its link, a .dusk name looked up first, saying "The message and its link don't agree.", and a pasted link with a word or a space after it, whatever field it ends with, saying so.
- Took a point that reads as a full stop, as in sofiadesign·dusk, for the .dusk name it imitates, in profile and contact names.
- Counted for a request no payment made before it was asked, nor one whose memo is another of the requests'.
- Filled in Send in the wallet's tab open already from a request link, in place, so the phone's Back in Firefox for Android asks Leave this payment? there too rather than going to Home.
- Put the suggested recovery words away as the page is hidden or loses the focus, back only as the box is typed in again, with none in Firefox for Android, and brought the box typed in above the keyboard again on coming back.
- Named the payer's memo in the Android app's notice for money that came in.
- Asked Leave this payment? (Leave / Stay) before Back drops a payment a link or a QR code filled in, in Firefox for Android and the Android app too.
- Showed the shielded balance as reading, or as can't be read now without a network, till a sync has gone through, rather than 0 DUSK with Not synced or Sync failed.
- Said one thing at a time of a payment that waited, on Home: Not sent yet while it waits and Sending as it goes out, and listed it in Activity as it went out, rather than in neither for a while; and in Firefox for Android that it goes on while the Keep open tab stays open.
- Gave each request its own Share in the Android app, beside its Copy, in Request payment and in the list, with Share by the address for the address alone, and brought Request payment into view at its Amount as it's opened.
- Copied or shared a request paid already as its own link, rather than making a second one with the same invoice.
- Said the fee charged on Completed once a node that went silent answers again, rather than the most it could be.
- Read Rewards by year again after a stake or an unstake with Sozu, till the history lists it and it's counted.
- Said Staking's figures may be out of date while the node doesn't answer or the network's gone, as Home says its balance may be.
- Said under Import wallet's Mainnet and Testnet which holds real DUSK and which test DUSK with no value.
- Took a recovery phrase pasted into its boxes off the clipboard in Firefox for Android, writing a space over it, and one a phone's keyboard puts in whole from its clipboard too.
- Took an l, 1, ! or | for an i, as in Davld or Dav!d beside David, and a .dusk name in small capitals, circled letters or after a fullwidth point, as the look-alikes they are, in contact and profile names.
- Refused a link with any space in its amount, a tab too.
- Read a shared request pasted into Send's To by its link, as the web wallet does, with its line break or without, saying why where it has two links or words after its link.
- Said on Liquid staking that Sozu's rewards so far are before deposit fees, and in Rewards by year that what grew while held is after them.
- Said in the Android app that a payment waiting for the network goes out when the app is opened again, on Sent and Home, and in a notice while it's away, which says to open the app once the network's back.
- Said how much was paid and to whom in the Android app's notice that a payment arrived, keeping that off a locked screen that hides what notices say.
- Showed a memo on a payment from an address that isn't one of your profiles or contacts as the sender's words, small, muted and in quotes, after “From” their .dusk name or address “· not in your contacts”, in the memo's size, in Activity, on Home and in its details.
- Asked Firefox for the clipboardWrite permission, which it lists at install as “Input data to the clipboard”, to take a pasted recovery phrase off the clipboard there too.
- Counted the deposit fees as part of what unstaked stDUSK cost in Rewards by year, at its average cost, said under the table, and showed a year's loss with its minus sign, in DUSK and in your currency.
- Split Sozu's part of Rewards by year into what grew while held and what unstaking took out, saying where either couldn't be read.
- Worded the question for an amount that could be two as "Is that 1 or 1000?", with a button for each, which puts that amount in the field, on Send, Staking, Shield and Request.
- Read a link's amount as typing does, so a link's 2.125 asks which it is, as typing 2.125 does, where a wallet's own link writes 2.1250 and asks nothing.
- Answered a site's request made while its last one waits with -32002, request already pending, rather than a refusal.
- Told a site its request ended as the wallet locked with 4100, wallet locked, rather than a refusal.
- Showed the bar with Connect only for a site that asked the wallet for something or is connected.
- Opened a request link handed to the extension in place of the web page's tab on a phone.
- Asked for the password before Reset, as for removing a wallet.
- Listed fingerprint unlock in the Android app before the phone has a fingerprint, saying to add one first.
- Returned to the screen left after the Android app's Immediately lock, with what was typed on it.
- Kept a half-typed Send for its next opening after Back.
- Said the network a link or a QR code fills Send in to pay on.
- Shared and copied a request as a line a person reads, in both wallets' words, "Sofía asks you to pay 0.03 DUSK · Invoice 141", then "Pay here:" and its link, with its QR code's picture when shared from the Android app.
- Put Review's Confirm after its details on a phone turned sideways.
- Said on a phone's Sent that its notice comes while the wallet stays open.
- Said "Your payment arrived" in a phone's notices, without the amount, and opened the payment in the wallet from it.
- Offered Ask again in Firefox for Android once notices are off, in place of the phone's settings.
- Saved Activity's export and a QR code to the phone's Downloads in the Android app, saying so.
- Opened the explorer and other sites in the phone's browser from the app, never in the wallet's window.
- Kept the Android app's screens out of screenshots and the app switcher.
- Said things for a phone in the Android app: no browser, connected sites, Caps Lock or right-click.
- Put the Android app in the background from its first screen with Back, rather than closing it.
- Opened a site's approval in a tab where the browser has no windows, as in Firefox for Android.
- Made the popup's Connect ask in the site's approval, and kept it off Send, Shield, Stake, every Review and Sent.
- Opened the network choice from the pill before a wallet is set up and while it's locked, as Settings does.
- Asked before Reset in the wallet's own dialog rather than the browser's.
- Let Send's To field wrap onto more lines, so the whole address shows.
- Told a site nothing of the wallet's network or version before it connects; the network comes with the connection.
- Counted what's staked, natively and with Sozu, in Home's total balance, read with the public balance, and showed it beside the rest.
- Gave Sozu's rate as stDUSK grew over the last 30 days, on Liquid staking and Staking, where the chain says it.
- Gave native staking's rate as the chain paid stakers over the last 30 days, and said over what days each staking rate was measured.
- Made Activity's Export a file for accountants and tax tools, in Koinly's universal CSV: a quarter or any dates, your profile's name on it, transfers between your profiles marked, stDUSK and fees for staking, and values in your currency and Excel's accents when asked.
- Showed an amount and its fee to the last lux in a transaction's details, on Sent and on every Review; rows and balance lines stay short.
- Made a request link the https form, which opens the web wallet's Send filled in; Send also reads it pasted or scanned.
- Followed DUSK bridged to BNB Smart Chain or Ethereum to its end: On its way, then Arrived, with the bridge fee, what was received and its transaction there
- Listed DUSK bridged out under Sent and in under Received, as well as under Bridge
- Wrote and read amounts in the browser's language, so 1,001 doesn't read as about one on a Dutch browser
- Showed a migration's payout with its transaction on the other chain, not as a memo
- Link to the explorer at its own domain
- Opened and closed sections the same way, said Copied on the copy button instead of a toast, faded messages in place, and had Confirm and Approve ignore a click for half a second as they appear.
- Showed a turning ring beside the words while staking, Sozu, tokens, contacts or activity load.
- Opened the popup faster.
- Read a balance, Sozu's status or a token's balance once for a few seconds, checked the network's endpoints at most every 5 minutes unless one fails, and checked the .dusk lens once a session.
- Found where a deposit to DuskEVM arrived in fewer requests.
- Kept site connections, sends and DuskEVM arrivals per wallet: a site connected to one wallet sees nothing of another.
- Filled every word box from a whole recovery phrase pasted into any of them, with 24 boxes for 24 words.
- Said what's wrong with a recovery phrase after a paste or on leaving its boxes: a word that isn't one, a missing word, the count or the checksum.
- Gave the recovery phrase's word boxes a visible edge.
- Said on Forgot your password? and Reset wallet that they remove every recovery phrase here.
- Said Lock in Settings, and that auto-lock locks every wallet, when there's more than one wallet.
- Called a profile's label its name in Settings.
- Named a send's recipient in Activity by its verified `.dusk` name before the name typed when sending.
- Showed a failed shield's details as a shield's, from the public balance to the shielded one.
- Dropped Submitted and Shielded reservation from a send's Technical details once the chain's history has all of it.
- Named DUSK bridged to and from BNB Smart Chain and Ethereum in Activity by their routes, To BNB Smart Chain and From Ethereum, under Bridge, with the bridge's account it went through.
- Named a `.dusk` name's reservation in Activity by the name its registration reveals, else Name reservation (step 1 of 2).
- Said on Send that a pasted 0x address is an EVM address, not a Dusk account, and kept Review off.
- Called a failed shield Shield attempt (failed) in Activity, and one that went through Shield, not Call convert.
- Named Dusk Domains' contracts in Technical details, and every named contract in approvals, as the explorer does.
- Said under Reset what it removes, and that your funds stay on Dusk.
- Hid Sozu's deposit fee in DUSK while balances are hidden, on the stake form and its Review.
- Worked out Sozu's yearly estimate from native staking's figure as shown, as the web wallet does, and added Not promised.
- Moved Sozu's contract from the stake form to its Review, under Custom fee.
- Dropped the note that a failed call is charged its whole gas limit.
- Said what's visible to everyone only on sends, not on staking Reviews or the bridge, allowance and other contract approvals.
- Shortened EVM addresses and transactions to 0x and four characters at each end, addresses with their checksum, and Dusk IDs to six at each end in approvals and notifications too.
- Renamed Exact fee to Fee paid under Technical details, and Function to Method in approvals.
- Showed stDUSK estimates to 4 decimals.
- Said only that native staking needs your own Dusk node, with Run a node to Dusk's docs on running one.
- Wrote dates and times as every Dusk app does: in English, on the language's clock, as "Mon 26 Oct 2026, 2:32 PM CET", in the export too.
- Wrote Dusk contract IDs without 0x, and an ellipsis as one character.
- Wrote fees under 0.01 DUSK to 2 significant digits, a maximum still rounded up.
- Said "no fee" on a failed row that paid none, not "fee 0 DUSK paid".
- Found the network by the chain ID its node gives, not its address: a custom node gets its network's names, Sozu, bridge, explorer and history, and one that hasn't said is Custom, not Mainnet.
- Named the contracts and accounts the network's file names, in Activity and Technical details.
- Named the bridge's chains as the network's routes do: BNB Smart Chain, and Sepolia on Testnet.
- Led a withdrawal's prove and claim approvals with what they cost, then the withdrawal.
- Named the connected site in the popup as its approval did: with its port, and http:// for a local one.
- Marked the popup's top row as its header and its page as main, for screen readers.
- Showed a profile's `.dusk` name beside its short account in the profile switcher.
- Said that native staking's Max keeps both fees: this stake's and the one to unstake later.
- Named a `.dusk` name's registration in Activity by the name it registered.
- Moved a contract call's contract from under its title to Technical details, with Copy.
- Hid a failed row's fee in Activity while balances are hidden.
- Said that unstaking from Sozu returns the DUSK in the same transaction, with no fee and no waiting.
- Gave stakes with Sozu a 5M gas limit and unstakes 10M, at the network's price, never under 2.5M and 4M.
- Showed a deposit to DuskEVM as To its DuskEVM address in Activity and its details, with Copy.
- Put the test network strip across the top of the full view, and kept it and the sidebar in place as the page scrolls.
- Asked to unlock before showing Contacts.
- Set section heads and balance labels in small capitals, the heads between grey brackets.
- Showed links and a transaction's ID in blue.
- Set addresses, IDs and block heights in Söhne Mono.
- Wrote times of day in the browser's own format, as the web wallet does.
- Shortened Staking's section head to Stake.
- Warned on a contact's page when its saved `.dusk` name has expired, isn't registered or has no address any more.
- Named whom a token approval lets spend in Activity, showed an allowance of 0 as a revoke, and listed approvals in the spender's contact Activity.
- Named the eye button Show balances while balances are hidden.
- Moved what a site's payment makes visible to everyone up, under the amount, in its approval window.
- Set every extension page's language to English.
- Showed the time zone with full dates and times in a transaction's details, the Sent screen and approvals.
- Moved Delete all contacts to Settings' Advanced, asking first, and showed each contact by its first letter.
- Kept Confirm and Approve off while a custom gas limit is under the minimum or the gas price is 0, with the reason under the field.
- Showed under Custom fee what the gas limit and price come to in DUSK.
- Showed a transaction's exact fee under Technical details.
- Said plainly that staking needs some public DUSK for the network fee, without an error before anything is typed.
- Kept Max on Staking to 4 decimals, and left the fee to unstake later.
- Named the profile on both staking Reviews by its `.dusk` name, and repeated before Confirm that it needs your own Dusk node.
- Showed on Sozu's Review what the stDUSK is worth now, and said why a contract call's fee cap is higher.
- Led Activity and a transaction's details with a saved contact's own name, its `.dusk` name beside it.
- Named Dusk Domains calls in Activity by what they did, such as "Registered a .dusk name", and Sozu's as "Staked with Sozu".
- Kept a deposit to DuskEVM's recipient with the transaction and showed it in its details.
- Stopped offering Add token and Import NFT on a contract call's details.
- Gave the site approval windows the calm look, with Reject and the approve button always in view, and the chain, node, function, call data and the site's own details under Details.
- Led a site's payment approval with the amount, the recipient's name and the fee.
- Said in the connect approval what a site sees and that it can't move funds without your approval, with its own wording for a request for the shielded address.
- Showed a saved contact's label beside the recipient's verified `.dusk` name in approvals, instead of in its place.
- Said on a public transfer's approval what becomes visible to everyone, and under which name.
- Showed what a site asks while the wallet is locked, with Reject beside Unlock.
- Showed the exact amount a site asks to send, every decimal.
- Refused `dusk_signMessage` strings that aren't hex or `base64:`-prefixed, instead of reading plain text as base64.
- Gave the popup a calmer look: lists on one surface, pill buttons, round home actions and plain section titles, in each system's own fonts.
- Reworked Staking into an overview with native and liquid staking as two equal choices, an amount screen that checks the 1,000 DUSK minimum as you type, and the owner and stake account under Advanced.
- Named Sozu as a third party wherever liquid staking shows, and said how much stDUSK a stake gets and what it's worth now.
- Showed toasts at the bottom of the popup, outside the page that scrolls, long enough to reach their action, and announced to screen readers.
- Showed errors under their field instead of only in a toast.
- Hid amounts in toasts and on the Sent screen while balances are hidden.
- Showed every amount and fee in one format: at most 4 decimals, no trailing zeros, thousands grouped, with DUSK; a fee's maximum rounds up, a fee paid to the nearest.
- Set fees at the network's gas price, with one Custom fee for your own limit and price, and a warning under the minimum gas limit as you type.
- Restyled Send, Shield and Unshield: one large amount field, what's available after fees with Max, and errors under the field.
- Stopped offering Save to Contacts for your own account or address.
- Restyled Receive, Contacts and Settings, and showed what a `.dusk` name reaches under it on Receive.
- Restyled the token and NFT screens, onboarding and Unlock, and kept the full view's pages to one readable column.
- Shortened every Dusk address, contract ID and transaction ID the same way, to its first and last six characters.
- Named a profile without a `.dusk` name by its label in the header, with its account in the tooltip and the profile switcher.
- Named profiles by their verified `.dusk` names in Settings and its profile pickers.
- Offered auto-lock after 5 or 15 minutes, 15 by default, or Off; an open popup nobody uses locks too.
- Asked before disconnecting all sites, and moved Reset wallet to the end of Settings.
- Showed Activity's rows with a direction icon and the other side's name first; a failed one says nothing was sent and the fee paid.
- Showed a synced transaction's time from its block, or Syncing… until its outcome comes.
- Reworked a transaction's details into a summary of who, how much and its status, then its date, memo, fee, profile and ID, with block and gas under Technical details.
- Hid Activity's amounts and a transaction's amount while balances are hidden; fees stay visible.
- Said known chain errors in plain words, with the chain's own under Technical details.
- Moved the account's explorer link from Home's History ↗ to the end of Activity, on the Dusk explorer instead of DuskScan.
- Cleared the wallet's transactions, shielded notes and history on reset.
- Removed Review's Cancel. ([#126])
- Cut repeated text across the popup, labelled its fields for screen readers and drew its icon buttons as SVG icons. ([#126])
- Opened Receive on the public account, as the web wallet does. ([web-wallet#970])
- Picked the profile to connect from option cards instead of a dropdown. ([#127])
- Opened the profile switcher from the header's account chip, with a copy button per account. ([#125])
- Moved Refresh from the header to the balance. ([#125])
- Showed Receive's name and short address in one-line fields with copy buttons. ([#125])
- Pinned the shared typed-data RC through JSR's npm compatibility registry for reproducible installs. ([#22])
- Used `@dusk/typed-data` for typed-data validation, hashing and signed-message construction. ([#22])
- Gated dApp RPC requests on the canonical method list before any permission lookup or approval prompt, so methods absent from the advertised surface are unreachable rather than merely undocumented. Deliberately refused methods still report why instead of "Unknown method".
- Defaulted public transfers to 2.5M gas, set gas minimums for shield (30M) and public staking (35M), and lowered the unshield minimum to 30M, matching the web wallet. ([web-wallet#969](https://github.com/dusk-network/web-wallet/issues/969))

### Security

- Encrypted contacts with a key only the unlocked wallet has, kept apart for each wallet, and moved plain ones in on the first unlock.
- Deleted contacts on Reset wallet, and started a new or imported wallet with none.
- Rejected non-integer and out-of-u8-range profile indices before BLS key derivation. ([#117])
- Pinned direct Noble dependencies to exact reviewed versions. ([#22])
- Typed-data signatures cover a domain-separated message rather than the bare 32-byte digest, so they cannot be produced by, or replayed as, a signature over a caller-supplied digest.

### Fixed

- Said Not in your contacts beside the recipient of a site's request to pay, or to send tokens, that's none of your profiles or contacts, as Send's Review says it, where the window tagged only those it knew; nothing is said where the contacts couldn't be read.
- Said You haven't connected this site before. on the connection window of a site never connected to a wallet here, or forgotten since, where a first connection looked like any other's.
- Said Reading the token… on a site's token call, with Approve off, until the token's details come, and where they can't be read showed the call's raw units beside its contract, rather than those units as an unnamed token's amount ("10,000,000,000 TOKEN" for 10 stDUSK).
- Said what in a pasted message disagrees with its link, as "The message says 0.002 DUSK; its link asks 0.15 DUSK.", and kept a refused paste in To rather than emptying it.
- Refused a pasted message whose request line names its payee with a spaced or look-alike dot, that says a total with no unit, or that names another Dusk address than its link's.
- Opened the popup again on Home's Not sent reminder, Send it now and all, after Send it now's Review was closed, rather than on a filled Send form.
- Showed Staking's figures read last, saying they may be out of date and when they were read, while the node doesn't answer, as Home does, and said Staking can't be read now rather than loading on, offline or once the node's had its time.
- Kept a payment that went out after Don't send marked Sent after you chose not to send in Activity and on its details, with when it went, until it's opened once, rather than a plain Sent row after a few seconds.
- Said Checking what your account sent… on a payment held as its account sent something else meanwhile, Send it too and Don't send off, until the node says what it was, rather than "something else" for the first seconds.
- Offered your own profiles, then your contacts, in Send's To before any .dusk name, and guessed at no .dusk name for one of your own names: "Profile" offered profile.dusk.
- Said on Review what an address that isn't a contact sent you from every payment kept on the device, older ones read from the network as needed, not only those Activity had shown.
- Hid the words of Hold to show words in Firefox for Android the moment a hold is cut into, by a second touch or a menu, as well as when it's let go, and a minute into one hold.
- Said when the figures were last read on every "may be out of date" note, Home's and Staking's, also once the node goes silent or the browser goes offline while the wallet shows: "Last read at 10:02".
- Said on an unstake's and a claim's Review what you receive, with the network fee on its own, rather than a total of the fee alone; and counted your own Sozu unstake in Rewards by year once it's in its block, saying Reading… till then.
- Said in Send's To which .dusk name one written with another point, a look-alike letter or a hidden character looks like, at once, rather than Unknown; and took a dot above, a Braille dot and spaces around a point in a profile's name for the .dusk name it imitates.
- Read the whole of a pasted payment message, through characters that can't be seen and look-alike letters, refusing one whose amount, network or .dusk name anywhere in it isn't its link's, "You are asked" and "Please pay" read as the wallet's own line; words that state none of these may surround the link.
- Kept a date's or a list's picker open in the Android app while the wallet draws its page again, and took "Choose both days." away once both are chosen.
- Focused the password box as Unlock, Check your recovery words and Reset wallet open, with the keyboard up in the Android app.
- Said on the setup screen which network a payment link that opened the app before there was a wallet is for, and when it was opened; once the wallet's made, Send says when, and a link older than ten minutes goes, as one behind the lock does.
- Said Not sent yet, with Send it now and Don't send, of a stake, a contract call or any other public transaction of the wallet's own that the network never got as its connection went, rather than Not confirmed for good; Send it now sends the very same transaction, Don't send says it may still arrive and shows it as Sent, with a notice, if it does, and one whose place another took says Not sent.
- Told a connected site nothing as you switch to another profile, or as its profile's name is checked again and found the same, and refused in the page itself a site's request whose parameters carry a prototype or a "__proto__" key, which the wallet was answering as an empty one.
- Showed the Android app's notice that a payment is waiting for the network wherever the phone allows the app's notices, rather than only after Tell me when it arrives.
- Sent a payment kept by the previous version again with Send it now, rather than saying the wallet, profile or network changed.
- Kept notices for money coming in off in the Android app when the setting is turned on and off quickly.
- Said a payment the wallet stopped on as it went out wasn't sent only once the account's transaction at its nonce is seen to be another, never on the nonce alone.
- Opened a payment notice tapped after Android had closed the app on its payment once unlocked, rather than on Home with a passing toast, and one for money that came in after the app locked itself.
- Kept Can't reach the network off the Android app's screen as it reconnects, as when a notice's tap brings it back.
- Found a payment a notice opens among every payment on the device, also behind 50 newer ones.
- Searched every payment kept on the device in Activity when older ones can't be read, such as offline, rather than only the rows shown.
- Kept a warning said as a field is typed in, such as that the same payment is waiting or that the recovery phrase is still on the clipboard, above a phone's keyboard with the button after it, in Firefox for Android and the app.
- Looked for a send every 10 to 30 seconds for its first two minutes once the Android app is left, so its notice comes within moments of its block rather than minutes after.
- Opened a tapped payment notice in the Android app on its payment at once, rather than after seconds of the screen left behind.
- Looked up again the .dusk names Activity couldn't look up without a signal, once the network is back and on Refresh, rather than only after a restart.
- Kept the password box for turning fingerprint unlock on in the Android app open while the password is typed, rather than closing it at the first letter.
- Refused a profile's name that is a .dusk name registered to another account, looked up first, rather than asking, and took one that is the profile's own without a question; asked about a name with a digit for a letter, as Dav1d beside David, or a v for a y, as Wendv beside Wendy.
- Left a currency value out of a test network's export, saying where the choice would be that test DUSK has no value.
- Counted Sozu's deposit fees in what grew while held too, at the same average cost as what unstaking took out, so one is part of the other and a loss shows in both.
- Took Send it now on a payment Home says wasn't sent straight to Review, to send from there, kept the notice until the payment is handed over, and called Drop Don't send, as the web wallet does.
- Kept a payment from Send on the device the moment it's confirmed, so one the Android app is ended on before it goes out comes back on Home as not sent, rather than vanishing.
- Asked the node about a payment handed over just as the signal went, by its ID, its queue and the account's nonce: one it never had goes out once more as the same transaction, or, where the wallet stopped meanwhile, is said not sent with Send it now; none shows in Activity as sent before the node has it.
- Said on Sent and on Home that a payment handed over without an answer may have gone out already, rather than that nothing had left the wallet, with no Cancel.
- Sent a payment waiting for the network as soon as the Android app is open again, rather than up to a minute after.
- Kept the field being typed in on show above the keyboard with a phone turned sideways, the Testnet band and the top bar out of its way, and showed the screen whole again once it's upright and the keyboard's gone.
- Took a recovery phrase pasted into its boxes off the clipboard, where any app or page could read it, and said it's still there where the browser won't let it go.
- Gave the tab Firefox for Android keeps the wallet running in Open the wallet, and said on it whether the last payment went through, is on its way or waits for the network, rather than a page with no way back.
- Asked on Import wallet which network the wallet is for, Mainnet or Testnet, neither picked until one is and Import waiting for it, and opened it there, rather than on Mainnet with nothing in it.
- Picked the default gas price by both wallets' one rule, for every kind of transaction: the network's minimum while what waits in the node's mempool fits in the next block, as Sozu's activation waiting alone after a stake does, else what waits' median, up to five times the minimum, saying on Review that the network is busy and the price can be raised when it's over that.
- Saved a profile's name or a contact's that asks a question only once it's answered, with Yes, save it, asked about any .dusk name in a profile's name, a contact's or not, and about a contact's name another contact's starts as, as a plain "Lucas" beside "Lucas (petit-fils)", in both wallets' words.
- Showed the balance read last, said to be out of date with when it was read, where it can't be read now, as when the wallet opens with no signal, rather than a dash, and named the part the node couldn't give, as the stake.
- Opened a payment from its notice in the Android app at once, as the notice knew it, without waiting for the network to come back, and said a payment on Sent is being looked up, never that it's taking long, until the node answers.
- Sent a payment that couldn't reach the network at Confirm once the network answers, as the web wallet does, with Cancel on its screen and on Home until then, and payments that waited one at a time, in their order.
- Said on Home that a payment waiting for the network wasn't sent once the wallet closed or locked before it went, with Send it now and Don't send, never sending it by itself.
- Listed each payment waiting for the network on Home with its amount, recipient, memo and time, and said on Send and Review when the same payment is waiting already.
- Left payments waiting for the network out of Send's Available and Max.
- Showed money that came in on Home and in Activity by itself while the wallet shows, read again every 30 seconds, and had Refresh read Activity too.
- Moved on to the next box at a space typed after a recovery word on a phone, as Enter does, rather than running every word into the first box.
- Put revokes, and approvals no migration spent, in the export, each once, in the file of the profile its migration paid, as the web wallet does, and said whose network fees on other chains the file has and which it may be short of.
- Said under Rewards by year, in the web wallet's words, that taken out by unstaking is part of grown while held and how it's counted, and kept a year's figures while a new unstake's are read, rather than couldn't be read.
- Asked about a profile's name that is a contact's .dusk name, naming that contact, or that starts as another profile's .dusk name, and refused look-alikes in letter pairs, as VVendy for Wendy, with app-core's one check, as the web wallet does.
- Refused a request link whose amount isn't a plain number, as a hidden character or a # in it, or whose field names hide something or only look like a field's, rather than reading it without a word, and said a memo's line break in the web wallet's words.
- Asked "Is that 1 or 1000?" of a lone point or comma before three digits in every language, as "1.000" on an English phone, and filled Max with a fourth decimal where three would ask.
- Booked a transfer to BNB Smart Chain or Ethereum in the export as what reached the other side, with the bridge fee in the fee column.
- Opened a payment from its notice in the Android app as the notice knew it, in its block, while the app reconnects, with no Not confirmed or Can't reach the network first.
- Said one thing about notices on a phone's Sent: in Firefox, that the payment goes on if the wallet's closed but its notice comes only while it stays open; in the app, that the notice comes.
- Opened the Android app on Send again, with what was typed, once unlocked after Android ended it in the background, and kept a draft left with Back through that too.
- Looked a payment on Sent up by its ID once its watcher had said nothing for 20 seconds, as after a lost signal, so it says Completed when it is, and read a completed payment's fee again until Completed says it.
- Turned a request shown in Receive to Paid twice, with Send back, as a second payment comes in: Receive looks again every 30 seconds while it shows, paid or not.
- Said a request was paid already on Send's form as soon as a link fills it in, pasted or opened, not only on Review, and named another profile of the wallet's by its own name there.
- Said there's no connection on a send's Sending step while the browser is offline.
- Kept every letter typed in Activity's search and Send's fields on a phone, in their order, by drawing the screen again only once the typing stops.
- Refused a site's dusk_getPublicBalance for an account or profile it isn't connected to, or with anything else the method doesn't take, under any key or on a prototype, rather than answering with the connected profile's balance, and any site's request with anything on a prototype in its parameters.
- Opened Home on reloading the extension's tab after a request link was paid or left, rather than the same payment filled in again.
- Dropped what a link or a QR code filled in once Send is left, rather than bringing it back in the next Send, and its Filled in from line once another recipient is picked in Contacts.
- Typed a recovery phrase's words on a phone in boxes no browser offers to keep as a password, still unseen and kept from the keyboard's learning, and emptied them, and the passwords beside them, as the screen is left.
- Kept Firefox's offer of a strong password of its own off the wallet's password fields.
- Measured native staking's rate over the 30 days to the last whole day of blocks, counting every stake, so it no longer moves from one block to the next and both wallets give the same figure.
- Said Can't reach the network, and that the balance may be out of date, soon after the node stops answering while the wallet is open.
- Kept the profile's name whole beside the network while it says Offline or Can't reach the network.
- Kept the staking rates measured last, with their days, while they can't be read again, rather than estimates at today's stake: native staking's until the next day of blocks, Sozu's for a day.
- Searched Activity's whole history as a search is typed, without Show more, and found a contact named in look-alike letters by the name as typed.
- Marked a contact whose name looks like another's on a transaction's details, as its row does, with its address once.
- Showed a request's memo as codes under its field, saying what to check, while it has hidden characters or look-alike digits.
- Refused a request link whose recipient Send can't pay, as a second address, a line break or a hidden character in to=, pasted, scanned or handed over by a site, as the web wallet does.
- Refused a link that says a field twice in two letter cases, as To= beside to=, a dusk:shielded- link to a public account or a dusk:public- link to a shielded address, saying which, and a dusk: link with a #.
- Refused a profile's name that is, or looks like, another profile's own name as well as its .dusk name.
- Asked whether a contact is someone else when its name and a profile's start the same, as "Lucas (petit-fils)" beside a profile called Lucas, and the same of a profile's name beside a contact's.
- Said Rewards by year in the web wallet's words, Sozu's by stDUSK's own rates with no rounding remainder, and added each reward's value in your currency when asked, from CoinGecko's prices.
- Asked for the unlock on a site's approval once the wallet locks, as when Firefox for Android's Keep open tab closes, rather than an Approve that does nothing.
- Said in the wallet's approval on a phone that a send approved as the signal dropped wasn't sent.
- Said a send is being looked up again as the wallet comes back, rather than the wait for a block that came.
- Said which network, wallet or profile a transaction is in when it isn't this one's, and opened it in its own network's explorer.
- Said on Send the fee its Review asks, at the network's gas price.
- Took one step back with each press of a phone's Back, also after a payment, rather than none two or three times.
- Kept the words typed on Import through a phone's Back, which asks first, rather than closing the wallet with them.
- Saved Auto-lock's time in the Android app, which said it couldn't, and locked the app after it.
- Turned fingerprint unlock off once the phone's fingerprints or screen lock went, said so, and offered it again.
- Brought up the keyboard for the password after the fingerprint prompt's Use password.
- Wrapped a saved QR's caption rather than cutting it.
- Asked for the camera as Scan QR opens in the Android app, rather than saying it was refused.
- Kept Memo and Review above the keyboard on Send opened again from its Review.
- Kept Copy request link above the keyboard with the request's fields.
- Showed a send's outcome as a notice in Firefox.
- Looked each send left waiting through a lost signal up again once the signal returns, and said Completed with its fee, or Not sent.
- Said Not sent for a send that couldn't reach the network.
- Said Offline on a Review and on a site's approval, holding Confirm and Approve until the connection is back.
- Said Offline in the Android app as soon as the phone loses its signal.
- Noted a site's approved send that didn't go out as Approved, not sent, in Connected sites.
- Said Offline or Can't reach the network under the network's name, and checked the network again once it answers.
- Ended "Checking network…" on setup once the network was checked.
- Asked before Back clears the recovery phrase and password typed on Import.
- Rejected a site's approval with the phone's first Back in Firefox for Android, no tap first, and went back to the site's tab.
- Kept a site's approval waiting while you switch tabs in Firefox for Android.
- Opened a request link or a notice in the wallet's tab already open, rather than another.
- Closed an approval's tab that said its request ended once you leave it, and said a connection request ended without pointing to Activity.
- Titled the tab Firefox for Android shows for the wallet's engine "Keep open", saying closing it locks the wallet.
- Stopped Firefox offering a strong password of its own for a new wallet password.
- Typed recovery words on a phone in boxes the keyboard learns nothing from, with Show words.
- Named a bridge's call in Connected sites with its approval's own words.
- Made Reveal, Hide and Copy on the recovery phrase a finger's size.
- Scrolled the field being typed in, and its button, above the keyboard in Firefox for Android's tab.
- Put a contact's name over the address in Send's To, the address at the field's whole width.
- Went back from Settings, and from Add wallet, to the screen it was opened from.
- Showed only the message and Choose image in Scan QR without a camera.
- Said in the app what the password on big sends covers without sites, and why the wallet stopped waiting for a send in plain words.
- Said No connection while a send waits offline, rather than how long a block takes.
- Gave the keyboard's room back as the phone turns, and put the page back where it was.
- Named a saved QR by what it asks and when it was made, wrote its amount, memo and name under the code, and said the name Android saved it as.
- Named a saved export by when it was made, and said the name Android saved it as.
- Read the balance again as the Android app comes back to the front.
- Kept a setup form's words and passwords through the wallet drawing again.
- Kept a site's approval through Firefox for Android stopping the wallet in the background, so Approve still works; if it can't, the approval and the site say the request ended.
- Rejected an approval with the phone's Back.
- Said a misspelled recovery word by Import wallet too.
- Fixed import and unlock that never finished in the app.
- Fixed Download QR in the app, which said "Failed to render QR".
- Showed the network's real status in the app.
- Started the Android app below the phone's status bar, its icons light on the dark page.
- Said a lost connection in words on a send's steps.
- Made a phone's Back button go one screen back inside the wallet, keeping what's typed, rather than closing it.
- Kept the field being typed in, and its button, above a phone's keyboard.
- Looked a payment up again as the wallet comes back after being left mid-send, so it no longer waits for a block that came.
- Kept Home's balance labels from running into their amounts on a phone.
- Filled the phone's width with the popup in Firefox for Android.
- Stopped Backspace in an empty recovery-word box from deleting the words before it.
- Started a payment request over when the profile, wallet or network changes.
- Made the contact search find recent recipients too.
- Opened Liquid staking on Stake after an unstake.
- Told a site the wallet couldn't show its request, rather than that it was cancelled, and said so in Connected sites.
- Refused a request link that says a field twice or has a user part before its host, and one for another network the moment it's put in, saying only why.
- Said when a number in a message to sign, a sign-in or a memo mixes digits of different scripts or reads right to left.
- Said when a number in a message to sign, a sign-in or a memo is in digits that look like other digits, as Bengali's ৪, a 4 that looks like an 8.
- Refused a contact's or a profile's name with hidden characters, and showed a contact saved with them by their codes, saying so.
- Refused a dusk: link for another network by the network its query names, and a link whose memo has a line break.
- Emptied the whole form when a link is refused, and said why for each refused link.
- Said what came in on every Paid request, one of any amount too.
- Listed each payment of a request paid twice with what it brought and when, and Send back on the extra one.
- Found what's searched typed without its accents, in Activity and Contacts, and an amount typed with either decimal mark.
- Showed each Activity row's memo under its name.
- Said what a stake or an unstake with Sozu got or gave back in stDUSK, and the rate, on Completed as soon as it went through, and in its details.
- Said at once when the connection drops, kept the balance read last as maybe out of date, and read it again by itself once back.
- Kept the extension's own files from sites: no page can load them, but for the provider script Firefox puts in it.
- Told a site that never connected, or whose connection ended, nothing as the wallet switches network.
- Opened one Send for each press when the web wallet hands a request over, however often it asks.
- Took a request from a page on this machine only while the wallet's node is there too, and only one that says its network.
- Kept Home's breakdown of Public, Shielded and Staked from starting a line with its dot when it wraps.
- Caught contact names that look alike in any script, by Unicode's table, and marked them in Contacts and Send's suggestions beside their addresses.
- Refused a contact named like one of your profiles, and called your other profiles "Your profile" on Review.
- Repeated on Review that a send goes to your own account, and said what to try after a wrong password.
- Took a paid request link off the page's address, so a reload doesn't bring the payment back ready to send.
- Said on Send when you already paid the same payment, and named Review's button Send … again.
- Showed Sent back, with when, rather than Send back once a request's extra payment went back.
- Dropped "so far" from what a Sozu stake got once it's final.
- Gave a request's payments to the second, so two in one minute differ.
- Drew addresses and amounts without the font's contextual alternates, so an x between digits stays an x.
- Put Review stake right under the amount, so a phone's keyboard doesn't cover it.
- Asked which amount is meant, and which spaces to leave out of one like 1 234,5, in the web wallet's words.
- Read a plain dusk:<address>?amount=&memo= link, and said a link's network can't be read rather than naming one twice.
- Refused a profile's name that is, or looks like, another profile's or a contact's.
- Showed what came in on a request of any amount in its badge, in plain colour, rather than a green Paid.
- Said a number's look-alike digits in the web wallet's words.
- Marked a contact whose name looks like another's on Send, Review and Activity, beside its address.
- Kept another wallet's shielded history out of Activity and Export when the wallet changes during a read; an Export it changes under saves nothing and says so.
- Said under a .dusk name when a node the wallet doesn't know checked it, and kept that node's answers from the network's own node's.
- Said plainly on Home when the balance can't be read, instead of showing what the node said.
- Warned on a contact name already in use, and on your own address.
- Read an amount as the browser's language groups it: 1 000 in French, 1'000 in Swiss German.
- Named Mainnet, Testnet and Devnet only at their exact addresses: any other node is Custom with its host, whatever it says of itself.
- Fixed the chain ID on everything signed, and refused to sign, saying why, while the node answers another.
- Showed the node's host in large type in a site's network-switch window, with what that node can see and show, and never Switch to Mainnet for another address.
- Kept the same recovery words through Back while a wallet is being created.
- Switched network as soon as it's chosen in Settings, and said a custom node isn't saved until Save.
- Went back to Mainnet on Reset, and removed the profile names, tokens, checked names and custom nodes kept with it.
- Neutralized and flagged characters that change how text reads, in messages to sign, sign-ins and memos: approvals, Review, Sent and a transaction's details.
- Checked the balance covers the amount and the fee in site approvals, forms and Reviews, saying how much is missing, with Approve and Confirm off.
- Said when a site chose the fee, compared with the network's price, with a way back to that price when it's high.
- Said why a node refused a transaction in the wallet's own words, never as its raw reply.
- Named your other profiles in Activity, a transaction's details, toasts and Send, and stopped offering to save them as contacts.
- Gave Request payment the checks Send has: an amount over 0, a memo of 512 bytes at most, and Copied goes when the request changes.
- Said when an amount could be two amounts, or has too many decimals, on every amount field.
- Kept Review off on Send and Shield while the amount typed won't do.
- Kept Confirm, and what stops it, in view on every Review.
- Wrote percentages, token amounts and examples in the browser's number format, and a time zone's name the same on every screen.
- Renamed Manage profiles in the profile menu to Profile names.
- Listed Devnet as Experimental, and the network menu's other hints, in Settings' network list.
- Refused a new password that's the same as the current one.
- Cleared a Sozu stake's "on its way" note once the stake is done, also after a browser restart.
- Refused a request link for another network in Send: it fills in nothing, says why, and can't be confirmed.
- Said "Filled in from the link. Check it before you send." under the recipient, in place of a toast over Review.
- Kept numbers beside right-to-left words in the order a site wrote them, in messages to sign, sign-ins, memos and a site's own words.
- Neutralized and flagged characters that change how text reads in a contract call's function: approvals, Activity and a transaction's details.
- Said when a message to sign or a sign-in's statement goes on below its box.
- Named the chain a site's transaction signs for in its Details, apart from the chain ID sites see.
- Kept a site's refusals in its record, however often it asks and cancels.
- Warned on a contact name that looks like another one's in other letters.
- Marked the network Custom while its prover or archiver isn't the network's own, saying whose, and refused plain http to another computer in Settings.
- Said what Max keeps of a stake with Sozu, and on its Review that the deposit fee doesn't come back.
- Showed what an unstake from Sozu brings back on Home and in Activity from the moment it's sent.
- Showed the whole address on Receive, with a Copy address button that says Copied.
- Showed the recovery words at 18 px, with I wrote it down kept in view.
- Stayed on Mainnet, Testnet or Devnet through a restore after a forgotten password; a custom node goes, as on Reset.
- Wrote the stDUSK a Sozu unstake burned in the accounting export, as the trade back.
- Said a Sozu stake or unstake is on its way on Staking, not "Nothing staked yet", and showed it there as it completes.
- Refused anything too long to be a name that isn't an address at To, with Review off.
- Joined up an address a chat app broke with spaces, at To and in Contacts.
- Refused a contact whose address is already saved under another name.
- Refused a contact name that looks like a .dusk name it isn't saved from.
- Hid the fee on the Sent screen with Hide balances.
- Hid what Max fills in with Hide balances, until an amount is typed.
- Dropped the error under Send's form once the recipient changes, and said so in plain words.
- Said why Send's Review went back after a switch of wallet, profile or network.
- Showed a memo's text in the order it was written.
- Hid the gas used on a transaction's page with Hide balances.
- The Staking page shows what is staked with Sozu and how to unstake it, instead of saying nothing is staked.
- Review goes back to the form when the wallet, profile or network changes.
- A public send's Review says the recipient's account shows too.
- Hide balances also hides the fee on a transaction's page.
- Sozu's unstake says no Sozu fee, as a network fee still applies.
- A mistyped account is refused at the To field and in Contacts. A memo over the network's limit says so under the field.
- Typing a contact's name offers that contact before any `.dusk` name.
- A transaction the wallet can't build says nothing was sent, in plain words.
- A decimal comma in an amount no longer disappears: 0,1 is 0.1, not 1. Input that is no amount gets an error instead of being changed.
- Read balances and sent tokens built on the DRC20 standard from the token list, and took a contract as a token recipient or spender.
- Restarted an old background worker left running after an update, which stopped the wallet unlocking.
- Read a site's DRC20 token calls in the DRC20 standard's form, with their exact amount and accounts, and warned on a token call the wallet can't read.
- Turned the camera off when a scan is closed before the camera starts.
- Showed an unshield as an unshield to a profile that only got its change, and two shielded payments one block made to one address as two transactions.
- Showed a gas refund from another account's bridge call as received, not as a withdrawal from DuskEVM.
- Kept syncing Activity when a transaction's time or outcome can't be read, and read it on the next sync.
- Kept what another page read of a reset dev or local node's history, and none of the old chain's times or outcomes.
- Kept looking for a bridge transfer's payment after a search missed it, rather than waiting for it for good.
- Said Arrived on an earlier deposit to DuskEVM also after a later one was sent, and waited for a deposit the archive doesn't list yet rather than taking another's payment.
- Showed amounts under 0.01 DUSK to two significant digits, as the other Dusk apps do.
- Sent nothing to a .dusk name whose public account isn't a valid key.
- Named a call that replaces a .dusk name's records in Activity, as one that changes them.
- Named only calls to Sozu's own pool as Sozu stakes and unstakes in Activity.
- Kept a contract's "·" with its short ID and Copy when its row wraps.
- Refused a stake with Sozu too small to get any stDUSK, and said the minimum.
- Kept Confirm off on Send's Review when the bridge's 1 DUSK fee takes the whole amount.
- Underlined links in a row's text, such as Run a node.
- Fixed links sitting higher than the section head beside them.
- Hid controls that showed while hidden: Review's Use the network's price, Max on an empty Send, and Settings' custom gas fields when off.
- Kept a profile label being typed when Settings redraws, and saved it when the field is left.
- Made the profile and network menus work from the keyboard.
- Gave every popup screen a heading for screen readers.
- Accepted a `Uint8Array` message in `dusk_signMessage` in Chrome, whose extension messaging turns it into an object.
- Fixed the popup moving Receive's QR and Review's recipient below the rest of the page. ([#125])
- Raised the shielded (Phoenix) transfer default gas limit to 50M and its minimum to 30M so shielded sends clear the node's spend-gas admission floor.
- Preserved the active unlock form, including entered text and in-flight submission state, across passive rerenders. ([#110](https://github.com/dusk-network/wallet/issues/110))
- Cleared unanchored spent-note caches before resync to prevent orphaned notes from reappearing. ([#106](https://github.com/dusk-network/wallet/issues/106))
- Committed prefetched shielded chunks before stopping at the scan target, including under slow RPC responses.
- Discarded abandoned unlock metadata errors and notifications after session or sync changes.
- Kept concurrent metadata initialization from overwriting committed shielded cursors and anchors.
- Backported the upstream W3sper stream reader so interrupted reads surface errors and can be retried; retained the published SDK pin without adding dependencies.
- Validated shielded cache anchors and rebuilt invalidated notes/cursors together after a reorg, preserving pending reservations. Cursors now represent the next note position. ([#106](https://github.com/dusk-network/wallet/issues/106))
- Surfaced failed spent-note reconciliation instead of reporting a healthy sync. ([#107](https://github.com/dusk-network/wallet/issues/107))
- Cancelled stale shielded sync work after lock, profile or network changes, including preflight and cache writes. ([#108](https://github.com/dusk-network/wallet/issues/108))
- Disabled typed-data approval when complete disclosure cannot match the pending digest within display limits. ([#113])
- Flagged typed-data formatting controls, line separators and non-NFC text without normalizing signed values. ([#113])
- Displayed empty typed-data structs with their paths and types, including array elements and row-limit disclosure. ([#22])
- Replaced Arabic Letter Mark in typed-data domain and message previews with a visible placeholder and warning. ([#22])
- Counted completed typed-data signing requests as auto-lock activity. ([#22])
- Matched typed-data byte previews to every accepted hex spelling. ([#22])
- Applied message-preview safeguards to typed-data domain strings. ([#22])
- Required an exact typed-data chain match before approval. ([#22])
- Rejected undeclared non-enumerable and symbol-keyed fields in typed-data structs. ([#22])
- Returned `INVALID_PARAMS` with the typed-data error code for hash-time value validation failures. ([#22])
- Visibly disclosed truncated strings in typed-data approval previews. ([#22])
- Required identifier field names in typed-data schemas. ([#22])
- Rejected unpaired UTF-16 surrogates in typed-data strings. ([#22])
- Updated the dApp quick start to use conflict-aware provider selection. ([dusk-network/connect#42](https://github.com/dusk-network/connect/issues/42))
- Serialized DRC20 and DRC721 encoded call arguments before browser extension messaging. ([#79])
- Generated fresh discovery UUIDv4 values per page/provider, separate from the stable bridge routing identifier. ([dusk-network/connect#42](https://github.com/dusk-network/connect/issues/42))
- Waited for the archive to have every block a shielded history needs, rather than keep it incomplete.
- Marked an unshield as Shielded in the export.
- Marked a deposit to DuskEVM Arrived only on the bridge's payment of a deposit from the same account.

[#22]: https://github.com/dusk-network/wallet/issues/22
[#113]: https://github.com/dusk-network/wallet/issues/113
[#117]: https://github.com/dusk-network/wallet/issues/117
[#125]: https://github.com/dusk-network/wallet/issues/125
[#126]: https://github.com/dusk-network/wallet/issues/126
[#127]: https://github.com/dusk-network/wallet/issues/127
[#130]: https://github.com/dusk-network/wallet/issues/130
[web-wallet#970]: https://github.com/dusk-network/web-wallet/issues/970

## [0.3.0] - 2026-06-23

### Added

- Added contact detail views with full saved addresses, Edit and Send actions, filtered local activity, and public explorer History links. ([#61])
- Added full receive-address display and QR PNG export from the receive view. ([#60])
- Added saved-contact badges to recent activity when the outgoing recipient matches an address book contact. ([#61])

### Changed

- Replaced the History tab with inline recent activity and explorer History access. ([#59])
- Componentized popup subnav headings and transfer recipient badges for more consistent wallet UI. ([#58], [#62])
- Improved public, shielded, and contact recipient badges across send, shield, and unshield flows. ([#62])
- Tightened wallet form behavior so value fields reject text input and Enter continues supported flows. ([#57])

### Fixed

- Fixed extension worker loading under browser extension content security policies. ([#62])
- Fixed auto-lock activity tracking across background worker restarts and preserved connected dApp locked-state profile events. ([#70])
- Kept account-type detection pills compact when adding or editing contacts. ([#61])

## [0.2.0] - 2026-06-18

### Added

- Added a repository privacy policy document for wallet extension store submissions. ([#29])
- Added owner-aware native staking position flows. ([#32])
- Added Sozu liquid staking support with hub discovery and live pool reads. ([#33])
- Added a Shield action to the full wallet view navigation. ([#43])

### Changed

- Changed the default wallet network from Testnet to Mainnet.
- Updated wallet-core to 1.7.1. ([#47])
- Updated dashboard action icons and extension icon contrast. ([#42], [#46])
- Clarified the transfer amount control and connected-site status UI. ([#44], [#45])
- Polished wallet copy across staking and other user-facing flows. ([#52])
- Updated the audited development toolchain so `npm audit` is clean. ([#55])

### Fixed

- Allowed users to retry approval unlocks after entering a wrong password. ([#41])
- Refreshed full-view lock state when the wallet auto-locks in the background. ([#51])
- Scoped provider bridge messages to Dusk Wallet so another installed Dusk provider does not receive the same dApp request. ([#53])

### Security

- Restricted dApp RPC and custom node switching to HTTPS origins/endpoints or local HTTP development endpoints. ([#54])

## [0.1.0] - 2026-05-28

### Added

- Added Chrome and Firefox extension builds for Dusk Wallet v0.1.0.
- Added wallet onboarding, mnemonic import, vault creation, unlock, lock, and auto-lock flows.
- Added profile-based account management aligned with Dusk Connect and the injected provider profile API.
- Added public account balance display and Phoenix/shielded balance display with shielded sync status.
- Added public transfer, shielded transfer, shielding, and unshielding flows.
- Added transaction activity and detail views with explorer links, fee details, execution state, and local wallet metadata.
- Added Dusk provider support for dApp profile connections, `dusk_requestProfiles`, `dusk_profiles`, `profilesChanged`, and `dusk_disconnect`.
- Added explicit shielded receive-address approvals through `dusk_requestShieldedAddress`.
- Added dApp approval flows for transactions, message signing, auth signing, contract calls, and watched assets.
- Added DRC20 and DRC721 watch-asset support.
- Added DRC20 transfer/approve UI and DRC721 import/detail support.
- Added data-driver backed decoding for known DRC20 and DRC721 contract-call approvals.
- Added sign-message approval previews for readable messages, with hash/length-only treatment for opaque byte payloads.
- Added gas editor controls and cached gas-price suggestions for transaction review flows.
- Added Phoenix-aware transfer gas defaults.
- Added expanded transaction lifecycle states for submitted, mempool, executed, failed, removed, and unknown transactions.
- Added mempool/chain reconciliation for submitted transactions when watcher state is incomplete.
- Added conservative Phoenix pending-nullifier reservation tracking for shielded transactions.
- Added a Phoenix spend mutex to prevent concurrent shielded sends from building against the same spendable note set.
- Added safe recheck support for old local transaction reservations.
- Added wallet e2e mnemonic import fixes so the Playwright flow can act as a release signal.
- Added Chrome Web Store and Firefox Add-ons release metadata and packaged build support.

### Changed

- Aligned public wallet docs with the profile provider API and v0.1 release/security guidance.
- Updated transaction copy so watcher timeouts and unknown Phoenix states do not read as execution failure.
- Updated activity and transaction-detail tone for unknown/removed states so they no longer visually imply failure.
- Updated provider responses so internal Phoenix pending-nullifier metadata stays wallet-local.
- Updated dApp transaction defaults and validation so transfer gas defaults are privacy-aware.
- Hardened dApp origin isolation and permission scoping.
- Hardened sensitive provider method validation for transactions, message signing, auth signing, and watched assets.
- Hardened vault and lock lifecycle behavior, including locked-wallet provider responses.
- Updated extension packaging, metadata, and store assets for the v0.1.0 release.
- Reduced browser extension polyfill, remote-code, and bundled dependency surface for v0.1.

### Fixed

- Prevented watcher timeout/unknown Phoenix transactions from being shown as execution failures.
- Prevented Phoenix pending-nullifier reservations from being automatically released on timeout, unknown status, removed status, or a single missing mempool poll.
- Prevented provider responses from leaking local pending nullifiers.

[Unreleased]: https://github.com/dusk-network/wallet/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/dusk-network/wallet/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/dusk-network/wallet/compare/v0.3.0...v0.4.0
[#79]: https://github.com/dusk-network/wallet/issues/79
[#80]: https://github.com/dusk-network/wallet/issues/80
[0.3.0]: https://github.com/dusk-network/wallet/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dusk-network/wallet/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/dusk-network/wallet/releases/tag/v0.1.0
