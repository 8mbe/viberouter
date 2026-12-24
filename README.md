<img src="assets/icon.svg" width="64" height="64" alt="">

# VibeRouter

[Open VibeRouter](index.html) · [Implementation plan](PLAN.md) · [Compare the designs](opendesign/mockups/provider-comparison/index.html)

The standalone prototype uses the Neon design. Open `index.html` in a browser. It works offline with sample data. Reload the page to reset the examples.

Quotas shows usage by provider. In Providers, select a CLI profile or API endpoint. The chart button opens that provider's quota breakdown. Logs shows sample requests.

## Editing the prototype

Edit the root `index.html` directly. The [comparison gallery](opendesign/mockups/provider-comparison/) reads this file for the Neon design. Run `bun opendesign/mockups/provider-comparison/build.ts` to refresh the gallery after an edit.
