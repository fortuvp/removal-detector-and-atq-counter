# Absent Detector

Detect items in **Absent** status with `numberOfRequests > 1` for Kleros Curate registries from an **Envio Hyperindex** endpoint, filter them by removal date, resolve their IPFS payload, compute rewards, and export tidy CSV reports.

## What It Does

- Reads the default date range from `config/date-range.json`, registry list from `config/registries.json`, and per-registry rewards from `config/rewards.json`.
- Queries every configured registry on your Envio endpoint.
- Keeps items where:
  - `status === "Absent"`
  - `numberOfRequests > minRequests`
  - A **ClearingRequested** (removal) request exists
  - The removal submission or resolution time falls inside your `[start, end]` window.
- Resolves each item's IPFS payload to extract the tagged address (CAIP-10), assigns a canonical chain name via explorer references, and falls back to the registry's default chain when metadata is missing.
- Deduplicates entries per registry + tagged address, sorts using your preferred registry order, computes rewards with caps, and saves detailed and summary CSVs plus console previews.

## Quick Start

1. Create `.env` from `.env.example` and set your Envio endpoint.

   ```bash
   cp .env.example .env
   # then edit .env to set ENVIO_ENDPOINT
   ```

2. Update the config files:
   - `config/date-range.json` – set `start`, `end`, and optionally `timefield`.
   - `config/registries.json` – list every registry you want, add a label, optional fallback chain, and (optionally) `sortPriority` to control CSV ordering (lower numbers appear first).
   - `config/rewards.json` – assign `rewardPool` and `maxPerRemoval` for each registry.

3. Install dependencies and run the script:

   ```bash
   npm i
   npm run start
   ```

### Override via CLI

Override config values for a single run:

```bash
npm run start -- --start 2025-10-01 --end 2025-11-05 --timefield resolution \
  --registries 0x66260C69d03837016d88c9877e61e08Ef74C59F2,0x957A53A994860BE4750810131d9c876b2f52d6E1
```

CLI arguments take precedence over config files.

## Notes on Addresses

- The script normalizes addresses to lowercase for comparisons but leaves your CSV labels untouched.
- Registry addresses are queried exactly as provided. If your indexer is case-sensitive, supply checksum casing; the script still tries a lowercase fallback.

## Output

- Detailed CSV: `out/absent_<timefield>__<start>_to_<end>.csv`.
  - Columns: `Submitter`, `Registry`, `Chain`, `Address tagged`, `Registered at`, `Tx count`, `Reward amount`.
  - `Reward amount` is computed per registry as `min(reward_pool / total_removals, max_per_removal)` using `config/rewards.json`.
  - `Tx count` remains `N/A` so you can enrich it later if needed.
- Summary CSV: `out/absent_rewards_summary_<timefield>__<start>_to_<end>.csv`, aggregating rewards per submitter (`Recipient`, `Amount`) sorted by total payout.
- The console prints previews of both files after each run.

## Environment

Create a `.env` file with:

```
ENVIO_ENDPOINT=https://YOUR-ENVIO-ENDPOINT/graphql
REQUEST_PAGE_SIZE=500
# Optional: IPFS_GATEWAY=https://your-gateway/ipfs/
```

`REQUEST_PAGE_SIZE` and `IPFS_GATEWAY` are optional overrides.

## Troubleshooting

- If your Envio schema uses different field names, adjust `src/queries.ts`.
- Increase `REQUEST_PAGE_SIZE` if you hit pagination limits.
- Missing reward config entries fall back to `N/A`; add the registry address (checksum or lowercase) to `config/rewards.json` to enable payouts.
