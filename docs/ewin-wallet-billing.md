# E-WIN central wallet billing — operations (pulseodds)

Same pricing system as CaveBettor: **₦1,000/week · ₦3,000/month**, debited
from the subscriber's E-WIN central wallet through the hub bridge
(`POST {EWIN_CONVEX_SITE_URL}/wallet/v1`, HMAC-SHA256 over `{timestamp}.{body}`).
Checkout is fail-closed: it refuses to charge unless the hub quote matches
the app price exactly (100000 / 300000 kobo). If activation fails after the
debit, the charge is refunded automatically.

## Status (live)

- **Hub side — done.** The `pulseodds` platform is registered + verified on
  the hub bridge (`affable-dragon-883`), its signing key
  `EWIN_WALLET_KEY_PULSEODDS` is set in the hub Convex env, and the
  catalogue carries `plan.weekly` (100000 kobo) and `plan.monthly`
  (300000 kobo). Signed heartbeat returns `harmonization: "verified"`.
- **Pages side — done.** `EWIN_CONVEX_SITE_URL`, `EWIN_WALLET_KEY_PULSEODDS`
  and `WALLET_GRANT_SECRET` are set on the live Pages project
  (`sports-screener`, which serves pulseodds.ewinproject.org);
  `GET /billing/wallet` reports `walletConfigured: true`, and a real quote
  attempt reaches the bridge (declined only for unlinked accounts).
- **Convex side — pending one deploy.** `users:grantWalletPass` and the
  referral functions/tables are committed but not yet deployed to
  `gallant-minnow-735` because no deploy key is available to automation.
  Until `npx convex deploy` runs there (plus
  `npx convex env set WALLET_GRANT_SECRET <Pages value>`), a wallet
  checkout settles at quote/hold, fails the grant, and refunds — no
  subscriber can be charged without receiving the pass.

## App side — done in code

- Pages Function `functions/billing/wallet.js`: quote → hold → grant →
  auto-refund on grant failure, fail-closed on price.
- Convex `users:grantWalletPass`: secret-gated, idempotent by receipt,
  grants the `punter` tier.
- Referrals (25% lifetime): `convex/referrals.ts` — credits inside both
  settlement mutations (wallet grant + Flutterwave), checkout-page
  earnings card, ₦1,000-minimum payout requests.

## To finish (one step)

Provide the `gallant-minnow-735` Convex prod deploy key (Convex dashboard →
Settings → Deploy Keys), then: `npx convex deploy` and
`npx convex env set WALLET_GRANT_SECRET <value>`.
