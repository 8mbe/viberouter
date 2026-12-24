<img src="assets/icon.svg" width="64" height="64" alt="">

# VibeRouter

[Open VibeRouter](index.html) · [Implementation plan](PLAN.md) · [Compare the designs](opendesign/mockups/provider-comparison/index.html)

The standalone prototype uses the Neon design. Open `index.html` in a browser. It works offline with sample data. Reload the page to reset the examples.

Quotas plots the lower of the five-hour and weekly balances for a single CLI profile. Solid lines show sample usage. Dashed lines estimate what remains before each reset. The page updates every minute while visible. Viewing a profile here does not switch accounts. In Providers, select a CLI profile or API endpoint. The chart button opens that provider's quota breakdown. Logs shows sample requests.

## Editing the prototype

Edit the root `index.html` directly. The [comparison gallery](opendesign/mockups/provider-comparison/) reads this file for the Neon design. Run `bun opendesign/mockups/provider-comparison/build.ts` to refresh the gallery after an edit.

## Measuring latency

Run `bash bench/compare.sh /absolute/path/to/image.png` to compare direct requests with a streaming relay on loopback. The benchmark uses a local test provider and requires no API keys. The [plan](PLAN.md#latency-budget-and-local-results) records the Bun, Go and Rust comparison and the proposed latency targets.
