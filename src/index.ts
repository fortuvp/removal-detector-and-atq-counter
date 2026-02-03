// src/index.ts
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { GraphQLClient } from 'graphql-request';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { QUERY_ITEMS } from './queries.js';
import { parseRichAddress, getReference } from './chainRefs.js';

type TimeField = 'submission' | 'resolution';

type ItemRequest = {
  id: string;
  submissionTime?: string | null;
  resolutionTime?: string | null;
  disputed?: boolean | null;
  resolved?: boolean | null;
  requester?: string | null;
  challenger?: string | null;
  disputeID?: string | null;
  disputeOutcome?: string | null;
  finalRuling?: string | null;
  requestType?: string | null;
};

type Item = {
  id: string;
  itemID: string;
  registryAddress: string;
  status: string;
  numberOfRequests: number;
  latestRequestSubmissionTime?: string | null;
  latestRequestResolutionTime?: string | null;
  latestRequester?: string | null;
  latestChallenger?: string | null;
  data?: string | null;
  requests?: ItemRequest[];
};

type DateConfig = {
  start: string;
  end: string;
  timefield?: TimeField;
};

type RegistryConfigEntry = {
  address: string;
  label?: string;
  defaultChain?: string;
  sortPriority?: number;
};

type RegistryEntry = {
  address: string;
  label: string;
  defaultChain?: string;
  sortPriority?: number;
};

type RewardConfigEntry = {
  registry: string;
  rewardPool: number;
  maxPerRemoval?: number;
};

type RewardSettings = {
  rewardPool: number;
  maxPerRemoval: number;
};

type AtqConfig = {
  address?: string;
  label?: string;
};

type ContractInfo = {
  raw: string;
  address: string;
  chainId?: string;
  chainName?: string;
  chainLabel?: string;
  explorerUrl?: string;
};

type ProcessedRow = {
  submitter: string;
  registry: string;
  chain: string;
  addressTagged: string;
  removedAt: string;
  txCount: string;
  rewardAmount: string;
};

type ProcessedRowWithMeta = {
  row: ProcessedRow;
  sortMs: number;
  registryAddress: string;
  contractKey: string;
  registrySortPriority: number;
  rewardValue?: number;
};

type RegistrySubmissionRow = {
  itemId: string;
  submissionTime: string;
  resolutionTime: string;
  requester: string;
  metadata: string;
  rewarded: string;
  sortMs: number;
};

const DATE_CONFIG_PATH = path.resolve(process.cwd(), 'config', 'date-range.json');
const REGISTRY_CONFIG_PATH = path.resolve(process.cwd(), 'config', 'registries.json');
const REWARD_CONFIG_PATH = path.resolve(process.cwd(), 'config', 'rewards.json');
const ATQ_CONFIG_PATH = path.resolve(process.cwd(), 'config', 'atq-registry.json');
const DEFAULT_IPFS_GATEWAY = process.env.IPFS_GATEWAY ?? 'https://ipfs.io/ipfs/';
const DEFAULT_REGISTRY_ADDRESSES = [
  '0xeE1502e29795Ef6C2D60F8D7120596abE3baD990',
  '0x66260C69d03837016d88c9877e61e08Ef74C59F2',
  '0x957A53A994860BE4750810131d9c876b2f52d6E1'
];
const DEFAULT_ATQ_REGISTRY_ADDRESS = '0xAe6aaed5434244be3699c56E7Ebc828194F26dc3';

const argv = yargs(hideBin(process.argv))
  .option('start', { type: 'string', describe: 'Start date inclusive, YYYY-MM-DD' })
  .option('end', { type: 'string', describe: 'End date inclusive, YYYY-MM-DD' })
  .option('timefield', { type: 'string', choices: ['submission', 'resolution'] as const, describe: 'Which time field to filter by' })
  .option('registries', { type: 'string', describe: 'Comma-separated list of registry addresses to include' })
  .option('atqRegistry', { type: 'string', describe: 'Registry address for ATQ submissions report' })
  .option('status', { type: 'string', default: 'Absent', describe: 'Item status to match' })
  .option('minRequests', { type: 'number', default: 1, describe: 'Strictly greater than this number' })
  .help()
  .parseSync();

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    return JSON.parse(trimmed) as T;
  } catch (error) {
    console.warn(`Could not parse JSON from ${filePath}: ${(error as Error).message}`);
    return null;
  }
}

function parseDateISO(value: string): Date {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Date value cannot be empty.');
  }
  const dt = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid date: ${value}`);
  }
  return dt;
}

function timestampToMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (!str) return null;

  if (/^-?\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num)) return null;
    if (str.length >= 13) {
      return Math.trunc(num);
    }
    return Math.trunc(num * 1000);
  }

  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.getTime();
}

function timestampToIso(value: string | number | null | undefined): string {
  const ms = timestampToMs(value);
  if (ms === null) return '';
  return new Date(ms).toISOString();
}

function inRange(value: string | number | null | undefined, start: Date, end: Date): boolean {
  const ms = timestampToMs(value);
  if (ms === null) return false;
  return ms >= start.getTime() && ms <= end.getTime();
}

function normalizeAddress(value: string | undefined | null): string {
  if (!value) return '';
  return value.trim();
}

function parseCaip(value: string): { namespace: string; chainId?: string; address: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('eip155:')) {
    const parts = trimmed.split(':');
    if (parts.length >= 3) {
      return {
        namespace: parts[0],
        chainId: parts[1],
        address: parts.slice(2).join(':')
      };
    }
  }

  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    return { namespace: 'eip155', address: trimmed };
  }

  return null;
}

const metadataCache = new Map<string, any>();

// Rate limiter for IPFS requests to avoid 429 errors
class RateLimiter {
  private lastRequestTime = 0;
  private minIntervalMs: number;

  constructor(requestsPerSecond: number) {
    this.minIntervalMs = 1000 / requestsPerSecond;
  }

  async throttle(): Promise<void> {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;
    if (timeSinceLastRequest < this.minIntervalMs) {
      const delayMs = this.minIntervalMs - timeSinceLastRequest;
      await sleep(delayMs);
    }
    this.lastRequestTime = Date.now();
  }
}

const ipfsRateLimiter = new RateLimiter(5); // 5 requests per second

function normalizeIpfsPath(uri: string): { cacheKey: string; url: string } | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    return { cacheKey: trimmed, url: trimmed };
  }

  if (trimmed.startsWith('{')) {
    return null;
  }

  let pathPart = trimmed;
  pathPart = pathPart.replace(/^ipfs:\/\//i, '');
  pathPart = pathPart.replace(/^\/?ipfs\//i, '');
  pathPart = pathPart.replace(/^\/+/, '');

  if (!pathPart) return null;

  const cacheKey = pathPart;
  const url = DEFAULT_IPFS_GATEWAY.endsWith('/')
    ? `${DEFAULT_IPFS_GATEWAY}${pathPart}`
    : `${DEFAULT_IPFS_GATEWAY}/${pathPart}`;

  return { cacheKey, url };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fetchJson(url: string, redirectCount = 0, retryCount = 0): Promise<any> {
  if (redirectCount > 5) {
    return Promise.reject(new Error(`Too many redirects while fetching ${url}`));
  }

  return new Promise((resolve, reject) => {
    https
      .get(url, { timeout: 30000 }, (res) => {
        if (!res.statusCode) {
          reject(new Error('No status code returned from request.'));
          res.resume();
          return;
        }

        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = new URL(res.headers.location, url).toString();
          res.resume();
          fetchJson(redirectUrl, redirectCount + 1, retryCount).then(resolve).catch(reject);
          return;
        }

        // Handle rate limiting with retry
        if (res.statusCode === 429 && retryCount < 3) {
          res.resume();
          const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 1000;
          console.warn(`Rate limited (429) for ${url}, retrying in ${Math.round(delay)}ms...`);
          sleep(delay).then(() => {
            fetchJson(url, redirectCount, retryCount + 1).then(resolve).catch(reject);
          });
          return;
        }

        if (res.statusCode >= 400) {
          reject(new Error(`Request failed with status ${res.statusCode} for ${url}`));
          res.resume();
          return;
        }

        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(new Error(`Failed to parse JSON from ${url}: ${(error as Error).message}`));
          }
        });
      })
      .on('error', (err) => {
        if (retryCount < 3) {
          const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 1000;
          console.warn(`Network error for ${url}, retrying in ${Math.round(delay)}ms...`);
          sleep(delay).then(() => {
            fetchJson(url, redirectCount, retryCount + 1).then(resolve).catch(reject);
          });
        } else {
          reject(err);
        }
      })
      .on('timeout', () => {
        reject(new Error(`Request timeout for ${url}`));
      });
  });
}

async function loadItemMetadata(dataUri: string | null | undefined): Promise<any | null> {
  if (!dataUri) return null;
  const trimmed = dataUri.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      console.warn(`Failed to parse inline metadata JSON: ${(error as Error).message}`);
      return null;
    }
  }

  const normalized = normalizeIpfsPath(trimmed);
  if (!normalized) return null;

  if (metadataCache.has(normalized.cacheKey)) {
    return metadataCache.get(normalized.cacheKey);
  }

  try {
    await ipfsRateLimiter.throttle();
    const json = await fetchJson(normalized.url);
    metadataCache.set(normalized.cacheKey, json);
    return json;
  } catch (error) {
    console.warn(`Failed to load metadata for ${trimmed}: ${(error as Error).message}`);
    return null;
  }
}

function extractContractInfo(meta: any): ContractInfo | null {
  if (!meta || typeof meta !== 'object') return null;

  const values = meta.values && typeof meta.values === 'object' ? meta.values : null;
  const columns = Array.isArray(meta.columns) ? meta.columns : [];

  let addressLabel: string | undefined;
  for (const col of columns) {
    if (col && typeof col === 'object') {
      const label = String(col.label ?? '');
      const type = String(col.type ?? '').toLowerCase();
      if (type === 'rich address') {
        addressLabel = label;
        break;
      }
      if (!addressLabel && label.toLowerCase().includes('contract address')) {
        addressLabel = label;
      }
    }
  }

  let candidate: string | undefined;
  if (addressLabel && values) {
    const match = values[addressLabel];
    if (typeof match === 'string' && match.trim()) {
      candidate = match.trim();
    }
  }

  if (!candidate && values) {
    for (const value of Object.values(values)) {
      if (typeof value === 'string' && value.startsWith('eip155:')) {
        candidate = value;
        break;
      }
    }
  }

  if (!candidate && typeof meta.contractAddress === 'string') {
    candidate = meta.contractAddress;
  }

  if (!candidate) {
    return null;
  }

  const rich = parseRichAddress(candidate);
  if (rich) {
    return {
      raw: candidate,
      address: rich.address,
      chainId: rich.reference.id,
      chainName: rich.reference.name,
      chainLabel: rich.reference.label,
      explorerUrl: rich.link
    };
  }

  const parsed = parseCaip(candidate);
  if (parsed) {
    const ref = parsed.chainId ? getReference(parsed.namespace ?? 'eip155', parsed.chainId) : null;
    const chainName = ref?.name ?? (parsed.chainId ? `Chain ${parsed.chainId}` : undefined);
    const chainLabel = ref?.label;
    const explorerUrl = ref ? `https://${ref.explorer.replace(/^https?:\/\//i, '')}/address/${parsed.address}` : undefined;
    return {
      raw: candidate,
      address: parsed.address,
      chainId: parsed.chainId,
      chainName,
      chainLabel,
      explorerUrl
    };
  }

  return {
    raw: candidate,
    address: candidate
  };
}

function getLatestRequestOfType(item: Item, type: string): ItemRequest | null {
  const normalized = type.toLowerCase();
  const matches = (item.requests ?? []).filter((req) => (req.requestType ?? '').toLowerCase() === normalized);
  if (!matches.length) return null;
  return matches
    .slice()
    .sort((a, b) => (timestampToMs(b.submissionTime) ?? -Infinity) - (timestampToMs(a.submissionTime) ?? -Infinity))[0];
}

function getEarliestRequestOfType(item: Item, type: string): ItemRequest | null {
  const normalized = type.toLowerCase();
  const matches = (item.requests ?? []).filter((req) => (req.requestType ?? '').toLowerCase() === normalized);
  if (!matches.length) return null;
  return matches
    .slice()
    .sort((a, b) => (timestampToMs(a.submissionTime) ?? Infinity) - (timestampToMs(b.submissionTime) ?? Infinity))[0];
}

function csvEscape(value: string): string {
  const str = value ?? '';
  if (str.includes(',') || str.includes('\n') || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatDisplayDate(value: string | number | null | undefined): string {
  const ms = timestampToMs(value);
  if (ms === null) return '';
  const dt = new Date(ms);
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  let hours = dt.getUTCHours();
  const minutes = String(dt.getUTCMinutes()).padStart(2, '0');
  const seconds = String(dt.getUTCSeconds()).padStart(2, '0');
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} ${suffix}`;
}

function buildMetadataSummary(meta: any): string {
  if (!meta || typeof meta !== 'object') return '';

  const values = meta.values && typeof meta.values === 'object' ? meta.values : {};
  const columns = Array.isArray(meta.columns) ? meta.columns : [];
  const pairs: string[] = [];
  const seen = new Set<string>();

  for (const col of columns) {
    if (!col || typeof col !== 'object') continue;
    const label = String(col.label ?? '').trim();
    if (!label) continue;
    const value = values[label];
    pairs.push(`${label}:${value ?? ''}`);
    seen.add(label);
  }

  for (const [key, value] of Object.entries(values)) {
    if (seen.has(key)) continue;
    pairs.push(`${key}:${value ?? ''}`);
  }

  return pairs.join(', ');
}

function toCsvRow(row: ProcessedRow): string {
  return [
    row.submitter,
    row.registry,
    row.chain,
    row.addressTagged,
    row.removedAt,
    row.txCount,
    row.rewardAmount
  ].map(csvEscape).join(',');
}

function buildDateRange(): { start: Date; end: Date; timefield: TimeField; startLabel: string; endLabel: string } {
  const dateConfig = readJsonFile<DateConfig>(DATE_CONFIG_PATH);
  const startInput = argv.start ?? dateConfig?.start;
  const endInput = argv.end ?? dateConfig?.end;
  const timefield = (argv.timefield ?? dateConfig?.timefield ?? 'submission') as TimeField;

  if (!startInput || !endInput) {
    throw new Error(`Missing start/end date. Provide CLI flags or populate ${DATE_CONFIG_PATH}.`);
  }

  const startDate = parseDateISO(startInput);
  const endDate = new Date(parseDateISO(endInput).getTime() + 24 * 60 * 60 * 1000 - 1);

  return { start: startDate, end: endDate, timefield, startLabel: startInput, endLabel: endInput };
}

function buildRegistryList(): RegistryEntry[] {
  const registryConfig = readJsonFile<RegistryConfigEntry[]>(REGISTRY_CONFIG_PATH) ?? [];
  const configMap = new Map<string, RegistryConfigEntry>();
  for (const entry of registryConfig) {
    if (!entry?.address) continue;
    configMap.set(entry.address.toLowerCase(), entry);
  }

  const cliRegistries = typeof argv.registries === 'string'
    ? argv.registries.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const uniqueAddresses = new Map<string, RegistryEntry>();

  const pushAddress = (address: string) => {
    const normalized = address.trim();
    if (!normalized) return;
    const lowered = normalized.toLowerCase();
    if (uniqueAddresses.has(lowered)) return;
    const meta = configMap.get(lowered);
    uniqueAddresses.set(lowered, {
      address: normalized,
      label: meta?.label ?? normalized,
      defaultChain: meta?.defaultChain,
      sortPriority: meta?.sortPriority
    });
  };

  if (cliRegistries.length) {
    for (const addr of cliRegistries) pushAddress(addr);
  } else if (registryConfig.length) {
    for (const entry of registryConfig) pushAddress(entry.address);
  } else {
    for (const addr of DEFAULT_REGISTRY_ADDRESSES) pushAddress(addr);
  }

  const list = Array.from(uniqueAddresses.values());
  list.forEach((entry, index) => {
    if (entry.sortPriority === undefined) {
      entry.sortPriority = index;
    }
  });
  return list;
}

function buildRewardConfig(): Map<string, RewardSettings> {
  const entries = readJsonFile<RewardConfigEntry[]>(REWARD_CONFIG_PATH) ?? [];
  const map = new Map<string, RewardSettings>();

  for (const entry of entries) {
    if (!entry || !entry.registry) continue;
    const registryKey = entry.registry.trim().toLowerCase();
    if (!registryKey) continue;
    const rewardPool = Number(entry.rewardPool);
    const maxPerRemoval = entry.maxPerRemoval === undefined ? Number.POSITIVE_INFINITY : Number(entry.maxPerRemoval);

    if (!Number.isFinite(rewardPool) || rewardPool < 0) {
      console.warn(`Invalid reward pool for registry ${entry.registry}, skipping.`);
      continue;
    }

    const cappedMax = Number.isFinite(maxPerRemoval) && maxPerRemoval >= 0
      ? maxPerRemoval
      : Number.POSITIVE_INFINITY;

    map.set(registryKey, {
      rewardPool,
      maxPerRemoval: cappedMax
    });
  }

  return map;
}

function buildAtqRegistry(): { address: string; label: string } {
  const config = readJsonFile<AtqConfig>(ATQ_CONFIG_PATH) ?? {};
  const cliValue = typeof argv.atqRegistry === 'string' ? argv.atqRegistry.trim() : '';
  const address = cliValue || (config.address ?? '').trim() || DEFAULT_ATQ_REGISTRY_ADDRESS;
  const label = (config.label ?? '').trim() || 'ATQ submissions';
  return { address, label };
}

function formatReward(amount: number, decimals = 2): string {
  if (!Number.isFinite(amount)) return 'N/A';
  const factor = 10 ** decimals;
  const rounded = Math.round(amount * factor) / factor;
  let fixed = rounded.toFixed(decimals);
  if (decimals > 0) {
    fixed = fixed.replace(/\.?0+$/, '');
  }
  return fixed;
}

const ENVIO_ENDPOINT = process.env.ENVIO_ENDPOINT;
if (!ENVIO_ENDPOINT) {
  console.error('Missing ENVIO_ENDPOINT in .env');
  process.exit(1);
}

const PAGE_SIZE = Number(process.env.REQUEST_PAGE_SIZE || 500);
const client = new GraphQLClient(ENVIO_ENDPOINT);

async function fetchItemsForRegistry(registry: string, status: string, minReqs: number): Promise<Item[]> {
  const normalizedStatus = status?.toLowerCase() ?? '';
  const attempts = Array.from(new Set([registry, registry.toLowerCase()]));
  const aggregated = new Map<string, Item>();

  const fetchForAddress = async (queryAddress: string) => {
    const items: Item[] = [];
    let offset = 0;

    while (true) {
      const variables = {
        registry: queryAddress,
        limit: PAGE_SIZE,
        offset
      };

      try {
        const data = await client.request(QUERY_ITEMS, variables as any);
        const page: Item[] = ((data as any)?.LItem ?? []).map((entry: any) => ({
          ...entry,
          numberOfRequests: Number(entry.numberOfRequests ?? 0)
        }));

        const filteredPage = page.filter((entry) => {
          const statusMatches = normalizedStatus
            ? (entry.status ?? '').toLowerCase() === normalizedStatus
            : true;
          const requestMatches = Number(entry.numberOfRequests ?? 0) > minReqs;
          return statusMatches && requestMatches;
        });

        items.push(...filteredPage);

        if (page.length < PAGE_SIZE) {
          break;
        }

        offset += PAGE_SIZE;
      } catch (error: any) {
        console.error(`GraphQL request failed for registry ${registry}. Adjust src/queries.ts if schema differs.`);
        console.error(error?.response?.errors ?? error.message);
        break;
      }
    }

    return items;
  };

  for (const candidate of attempts) {
    if (!candidate) continue;
    const fetched = await fetchForAddress(candidate);
    for (const item of fetched) {
      aggregated.set(item.id, item);
    }
    if (aggregated.size > 0) {
      break;
    }
  }

  return Array.from(aggregated.values());
}

async function generateAtqRegisteredReport(
  startDate: Date,
  endDate: Date,
  timefield: TimeField,
  startLabel: string,
  endLabel: string
): Promise<{ outPath: string; rows: number; label: string }> {
  const { address: atqRegistryAddress, label: atqLabel } = buildAtqRegistry();
  console.log(`\nBuilding ATQ registered report for registry ${atqRegistryAddress} ...`);
  const items = await fetchItemsForRegistry(atqRegistryAddress, 'Registered', 0);
  const rows: RegistrySubmissionRow[] = [];

  for (const item of items) {
    const isRegistered = (item.status ?? '').toLowerCase() === 'registered';
    if (!isRegistered) continue;

    const registrationRequests = (item.requests ?? []).filter((req) => (req.requestType ?? '').toLowerCase() === 'registrationrequested');
    if (!registrationRequests.length) continue;

    const latestRegistration = registrationRequests
      .slice()
      .sort((a, b) => (timestampToMs(b.submissionTime) ?? -Infinity) - (timestampToMs(a.submissionTime) ?? -Infinity))[0];

    const lastEventMs = timestampToMs(latestRegistration.resolutionTime)
      ?? timestampToMs(latestRegistration.submissionTime)
      ?? timestampToMs(item.latestRequestResolutionTime)
      ?? timestampToMs(item.latestRequestSubmissionTime);
    if (lastEventMs === null || lastEventMs <= 0) continue;

    if (!inRange(lastEventMs, startDate, endDate)) continue;

    const metadata = await loadItemMetadata(item.data);
    const metadataSummary = buildMetadataSummary(metadata);

    rows.push({
      itemId: item.itemID,
      submissionTime: formatDisplayDate(latestRegistration.submissionTime),
      resolutionTime: formatDisplayDate(latestRegistration.resolutionTime),
      requester: normalizeAddress(latestRegistration.requester ?? item.latestRequester ?? ''),
      metadata: metadataSummary,
      rewarded: '',
      sortMs: lastEventMs
    });
  }

  rows.sort((a, b) => a.sortMs - b.sortMs);

  const monthLabel = String(startDate.getUTCMonth() + 1);
  const yearLabel = String(startDate.getUTCFullYear());

  const preludeRows = [
    ['ATQ registered', atqLabel, '', '', '', ''].join(','),
    ['Month:', monthLabel, '', '', '', ''].join(','),
    ['Year:', yearLabel, '', '', '', ''].join(',')
  ];

  const header = ['Item ID', 'Submission Time', 'Resolution Time', 'Requester', 'Metadata (CSV)', 'Rewarded'].join(',');
  const dataRows = rows.map((row) => [
    row.itemId,
    row.submissionTime,
    row.resolutionTime,
    row.requester,
    row.metadata,
    row.rewarded
  ].map(csvEscape).join(','));

  const safeTimefield = timefield === 'resolution' ? 'resolution' : 'submission';
  const fileName = `atq_submissions_registered_${safeTimefield}__${startLabel}_to_${endLabel}.csv`;
  const outPath = path.join('out', fileName);
  const csv = [...preludeRows, header, ...dataRows].join('\n');
  fs.writeFileSync(path.join(process.cwd(), outPath), csv, 'utf8');

  return { outPath, rows: dataRows.length, label: atqLabel };
}

async function generateAtqAbsentReport(
  startDate: Date,
  endDate: Date,
  timefield: TimeField,
  startLabel: string,
  endLabel: string
): Promise<{ outPath: string; rows: number; label: string }> {
  const { address: atqRegistryAddress, label: atqLabel } = buildAtqRegistry();
  const status = argv.status as string;
  const minReqs = Number(argv.minRequests ?? 1);

  console.log(`\nBuilding ATQ absent report for registry ${atqRegistryAddress} ...`);
  const items = await fetchItemsForRegistry(atqRegistryAddress, status, minReqs);
  const rows: RegistrySubmissionRow[] = [];

  for (const item of items) {
    const clearingRequest = getLatestRequestOfType(item, 'ClearingRequested');
    if (!clearingRequest) continue;

    const lastEventMs = timestampToMs(clearingRequest.resolutionTime)
      ?? timestampToMs(clearingRequest.submissionTime)
      ?? timestampToMs(item.latestRequestResolutionTime)
      ?? timestampToMs(item.latestRequestSubmissionTime);

    if (lastEventMs === null) continue;
    if (!inRange(lastEventMs, startDate, endDate)) continue;

    const metadata = await loadItemMetadata(item.data);
    const metadataSummary = buildMetadataSummary(metadata);

    rows.push({
      itemId: item.itemID,
      submissionTime: formatDisplayDate(clearingRequest.submissionTime),
      resolutionTime: formatDisplayDate(clearingRequest.resolutionTime),
      requester: normalizeAddress(clearingRequest.requester ?? item.latestRequester ?? ''),
      metadata: metadataSummary,
      rewarded: '',
      sortMs: lastEventMs
    });
  }

  rows.sort((a, b) => a.sortMs - b.sortMs);

  const monthLabel = String(startDate.getUTCMonth() + 1);
  const yearLabel = String(startDate.getUTCFullYear());

  const preludeRows = [
    ['ATQ absents', atqLabel, '', '', '', ''].join(','),
    ['Month:', monthLabel, '', '', '', ''].join(','),
    ['Year:', yearLabel, '', '', '', ''].join(',')
  ];

  const header = ['Item ID', 'Submission Time', 'Resolution Time', 'Requester', 'Metadata (CSV)', 'Rewarded'].join(',');
  const dataRows = rows.map((row) => [
    row.itemId,
    row.submissionTime,
    row.resolutionTime,
    row.requester,
    row.metadata,
    row.rewarded
  ].map(csvEscape).join(','));

  const safeTimefield = timefield === 'resolution' ? 'resolution' : 'submission';
  const fileName = `atq_submissions_absent_${safeTimefield}__${startLabel}_to_${endLabel}.csv`;
  const outPath = path.join('out', fileName);
  const csv = [...preludeRows, header, ...dataRows].join('\n');
  fs.writeFileSync(path.join(process.cwd(), outPath), csv, 'utf8');

  return { outPath, rows: dataRows.length, label: atqLabel };
}

async function processItem(
  item: Item,
  registryEntry: RegistryEntry,
  timefield: TimeField
): Promise<ProcessedRowWithMeta | null> {
  const clearingRequest = getLatestRequestOfType(item, 'ClearingRequested');
  if (!clearingRequest) return null;

  const registrationRequest = getEarliestRequestOfType(item, 'RegistrationRequested');

  const timeCandidate = timefield === 'submission'
    ? clearingRequest.submissionTime ?? item.latestRequestSubmissionTime ?? clearingRequest.resolutionTime
    : clearingRequest.resolutionTime ?? item.latestRequestResolutionTime ?? clearingRequest.submissionTime;

  const sortMs = timestampToMs(timeCandidate) ?? 0;

  const metadata = await loadItemMetadata(item.data);
  const contractInfo = extractContractInfo(metadata);

  if (metadata && !contractInfo) {
    console.warn(`No contract info extracted for item ${item.itemID}. Metadata keys: ${Object.keys(metadata)}`);
  }
  if (!metadata) {
    console.warn(`Missing metadata for item ${item.itemID} (${item.data ?? 'no data field'})`);
  }

  const submitter = normalizeAddress(clearingRequest.requester ?? item.latestRequester ?? '');
  const addressTagged = contractInfo?.address ?? '';
  const chain = contractInfo?.chainName
    ?? contractInfo?.chainLabel
    ?? registryEntry.defaultChain
    ?? (contractInfo?.chainId ? `Chain ${contractInfo.chainId}` : '');
  // Use the removal date (the one used for filtering) instead of registration date
  const removedAt = timestampToIso(timeCandidate);

  const row: ProcessedRow = {
    submitter,
    registry: registryEntry.label,
    chain,
    addressTagged,
    removedAt,
    txCount: 'N/A',
    rewardAmount: 'N/A'
  };

  // Include chain in the contract key to avoid deduplicating addresses on different chains
  const contractKey = addressTagged
    ? `${addressTagged.toLowerCase()}|${(chain || 'unknown').toLowerCase()}`
    : item.itemID.toLowerCase();

  return {
    row,
    sortMs,
    registryAddress: item.registryAddress,
    contractKey,
    registrySortPriority: registryEntry.sortPriority ?? Number.MAX_SAFE_INTEGER
  };
}

async function main() {
  fs.mkdirSync(path.join(process.cwd(), 'out'), { recursive: true });

  const {
    start: startDate,
    end: endDate,
    timefield,
    startLabel,
    endLabel
  } = buildDateRange();
  const registries = buildRegistryList();
  const rewardConfig = buildRewardConfig();

  if (!registries.length) {
    console.error('No registries provided. Use --registries or populate config/registries.json.');
    process.exit(1);
  }

  const status = argv.status as string;
  const minReqs = Number(argv.minRequests ?? 1);

  const candidates: Array<{ item: Item; registry: RegistryEntry }> = [];

  for (const registryEntry of registries) {
    console.log(`Fetching registry ${registryEntry.address} (${registryEntry.label}) ...`);
    const fetched = await fetchItemsForRegistry(registryEntry.address, status, minReqs);
    console.log(`  received ${fetched.length} items, filtering for removals within range ...`);

    for (const item of fetched) {
      const clearingRequest = getLatestRequestOfType(item, 'ClearingRequested');
      if (!clearingRequest) continue;

      const timeCandidate = timefield === 'submission'
        ? clearingRequest.submissionTime ?? item.latestRequestSubmissionTime ?? clearingRequest.resolutionTime
        : clearingRequest.resolutionTime ?? item.latestRequestResolutionTime ?? clearingRequest.submissionTime;

      if (!inRange(timeCandidate, startDate, endDate)) continue;

      candidates.push({ item, registry: registryEntry });
    }

    console.log(`  kept ${candidates.length} items so far.`);
  }

  const processed = await Promise.all(
    candidates.map(({ item, registry }) => processItem(item, registry, timefield))
  );

  const dedupe = new Map<string, ProcessedRowWithMeta>();
  for (const entry of processed) {
    if (!entry) continue;
    const key = `${entry.registryAddress.toLowerCase()}|${entry.contractKey}`;
    if (!dedupe.has(key) || dedupe.get(key)!.sortMs < entry.sortMs) {
      dedupe.set(key, entry);
    }
  }

  const dedupedEntries = Array.from(dedupe.values());
  const registryLabels = new Map<string, string>();
  for (const entry of dedupedEntries) {
    const registryKey = entry.registryAddress.toLowerCase();
    if (!registryLabels.has(registryKey)) {
      registryLabels.set(registryKey, entry.row.registry);
    }
  }

  const removalCounts = new Map<string, number>();
  for (const entry of dedupedEntries) {
    const registryKey = entry.registryAddress.toLowerCase();
    removalCounts.set(registryKey, (removalCounts.get(registryKey) ?? 0) + 1);
  }

  const rewardPerRegistry = new Map<string, number>();
  const missingRewardRegistries: string[] = [];
  for (const [registryKey, count] of removalCounts.entries()) {
    const rewardSetting = rewardConfig.get(registryKey);
    if (!rewardSetting) {
      if (count > 0) {
        missingRewardRegistries.push(registryKey);
      }
      continue;
    }
    if (count <= 0) continue;
    const perRemoval = rewardSetting.rewardPool / count;
    const capped = Math.min(perRemoval, rewardSetting.maxPerRemoval);
    rewardPerRegistry.set(registryKey, capped);
  }

  if (missingRewardRegistries.length) {
    const labelList = missingRewardRegistries.map((key) => registryLabels.get(key) ?? key);
    console.warn(`No reward config found for registries: ${labelList.join(', ')}`);
  }

  for (const entry of dedupedEntries) {
    const reward = rewardPerRegistry.get(entry.registryAddress.toLowerCase());
    if (reward !== undefined) {
      entry.rewardValue = reward;
      entry.row.rewardAmount = formatReward(reward);
    } else {
      entry.rewardValue = undefined;
      entry.row.rewardAmount = 'N/A';
    }
  }

  const rewardSummary = new Map<string, { display: string; amount: number }>();
  for (const entry of dedupedEntries) {
    if (entry.rewardValue === undefined) continue;
    const submitter = entry.row.submitter.trim();
    if (!submitter) continue;
    const key = submitter.toLowerCase();
    const existing = rewardSummary.get(key);
    if (existing) {
      existing.amount += entry.rewardValue;
    } else {
      rewardSummary.set(key, { display: submitter, amount: entry.rewardValue });
    }
  }

  dedupedEntries.sort((a, b) => {
    const priorityDiff = (a.registrySortPriority ?? Number.MAX_SAFE_INTEGER) - (b.registrySortPriority ?? Number.MAX_SAFE_INTEGER);
    if (priorityDiff !== 0) return priorityDiff;
    return b.sortMs - a.sortMs;
  });

  const rows = dedupedEntries.map((entry) => entry.row);

  const header = [
    'Submitter',
    'Registry',
    'Chain',
    'Address tagged',
    'Removed at',
    'Tx count',
    'Reward amount'
  ].join(',');

  const csvRows = rows.map(toCsvRow);
  const csv = [header, ...csvRows].join('\n');

  const safeTimefield = timefield === 'resolution' ? 'resolution' : 'submission';
  const fileName = `absent_${safeTimefield}__${startLabel}_to_${endLabel}.csv`;
  const outPath = path.join('out', fileName);
  fs.writeFileSync(path.join(process.cwd(), outPath), csv, 'utf8');

  const summaryHeader = ['Recipient', 'Amount'].join(',');
  const summaryEntries = Array.from(rewardSummary.values())
    .sort((a, b) => {
      if (b.amount !== a.amount) return b.amount - a.amount;
      return a.display.localeCompare(b.display);
    });
  const summaryRows = summaryEntries.map(({ display, amount }) => {
    return [display, formatReward(amount, 3)].map(csvEscape).join(',');
  });
  const summaryCsv = [summaryHeader, ...summaryRows].join('\n');
  const summaryFileName = `absent_rewards_summary_${safeTimefield}__${startLabel}_to_${endLabel}.csv`;
  const summaryOutPath = path.join('out', summaryFileName);
  fs.writeFileSync(path.join(process.cwd(), summaryOutPath), summaryCsv, 'utf8');

  console.log(`\nSaved ${rows.length} rows to ${outPath}`);
  console.log(`Saved ${summaryEntries.length} rows to ${summaryOutPath}`);
  console.log('\nPreview:');
  console.log([header, ...csvRows.slice(0, 5)].join('\n'));
  if (summaryEntries.length) {
    console.log('\nReward summary preview:');
    console.log([summaryHeader, ...summaryRows.slice(0, 5)].join('\n'));
  }

  const registeredReport = await generateAtqRegisteredReport(startDate, endDate, timefield, startLabel, endLabel);
  console.log(`\nSaved ${registeredReport.rows} rows to ${registeredReport.outPath} (${registeredReport.label})`);

  const absentReport = await generateAtqAbsentReport(startDate, endDate, timefield, startLabel, endLabel);
  console.log(`Saved ${absentReport.rows} rows to ${absentReport.outPath} (${absentReport.label})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
