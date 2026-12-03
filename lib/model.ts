// Token Radar model v2: a peer-calibrated token launch radar.
//
// One sealed snapshot in, one ranked board out. The board covers every slug in the snapshot's
// watchlist (the floor, never a ceiling) and every other rankable pre-token protocol in the
// snapshot, so a protocol that crosses the floor tomorrow is already scored today: the radar
// reads the snapshot's figures, never a hand-kept list of names. A protocol is pre-token when
// its record carries no token (no market cap, no CoinGecko id, no symbol); live-token protocols
// are kept apart and shown at the market's own values, never mixed into the ranked board.
//
// Implied value is calibrated from the snapshot itself, not from a fixed multiple:
//
//   peer       = the median market-cap / TVL of the snapshot's LIVE protocols in the same
//                category, each live ratio winsorised to [0.01, 5], shrunk toward the global
//                live median by the category's sample size, then clamped to [0.03, 1.5]
//   growth     = clamp(change_7d, -40, 60); growthMult = 1 + growth/100 x 0.35
//   maturity   = 0.75 + min(age_days, 1095)/1095 x 0.35   (unknown age: 365 days)
//   breadth    = 1 + 0.04 x min(log2(chains), 3)
//   implied    = max(1, round(tvl_usd x peer x growthMult x maturity x breadth))
//
// Every row also carries a confidence score (how much evidence backs its multiple: peer sample
// size, age on record, TVL scale, data completeness, growth stability) and an opportunity score
// (momentum, youth, chain breadth and watchlist status) so a reader can separate "worth a lot
// if it issues" from "worth farming first". No protocol name is ever special-cased.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface ModelConstants {
  prior_weight: number;
  ratio_floor: number;
  ratio_cap: number;
  peer_floor: number;
  peer_cap: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  breadth_per_doubling: number;
  breadth_max_doublings: number;
}

export const MODEL: ModelConstants = {
  prior_weight: 10,
  ratio_floor: 0.01,
  ratio_cap: 5,
  peer_floor: 0.03,
  peer_cap: 1.5,
  growth_weight: 0.35,
  growth_floor: -40,
  growth_cap: 60,
  maturity_floor: 0.75,
  maturity_range: 0.35,
  maturity_days: 1095,
  unknown_age_days: 365,
  breadth_per_doubling: 0.04,
  breadth_max_doublings: 3,
};

export const MODEL_VERSION = 'radar-2 peer-calibrated';

/** Live-token protocols the Live view carries, by market cap. */
export const LIVE_ROWS = 36;

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    peer_multiple: number;
    peer_sample: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    confidence: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  peer_multiple: number;
  peer_sample: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  confidence: number;
  opportunity: number;
  watchlist: boolean;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants & { global_multiple: number };
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Peer multiples from the snapshot's own live-token protocols. */
export interface PeerStats {
  global_multiple: number;
  by_category: Map<string, { median: number; sample: number }>;
}

export function peerStats(snapshot: Snapshot, model: ModelConstants = MODEL): PeerStats {
  const all: number[] = [];
  const groups = new Map<string, number[]>();
  for (const p of snapshot.protocols) {
    if (isPreToken(p) || p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = clamp(p.mcap_usd / p.tvl_usd, model.ratio_floor, model.ratio_cap);
    all.push(ratio);
    const key = p.category ?? '';
    const arr = groups.get(key) ?? [];
    arr.push(ratio);
    groups.set(key, arr);
  }
  const global = all.length > 0 ? median(all) : 0.2;
  const by_category = new Map<string, { median: number; sample: number }>();
  for (const [k, v] of groups) by_category.set(k, { median: median(v), sample: v.length });
  return { global_multiple: global, by_category };
}

/** One category's peer multiple: its live median shrunk toward the global median by sample size. */
export function peerMultiple(category: string | null, stats: PeerStats, model: ModelConstants = MODEL): { multiple: number; sample: number } {
  const g = stats.by_category.get(category ?? '');
  if (g === undefined) return { multiple: clamp(stats.global_multiple, model.peer_floor, model.peer_cap), sample: 0 };
  const shrunk = (g.sample * g.median + model.prior_weight * stats.global_multiple) / (g.sample + model.prior_weight);
  return { multiple: clamp(shrunk, model.peer_floor, model.peer_cap), sample: g.sample };
}

/** How much evidence backs a row's implied value, 5..98. */
export function confidenceFor(p: SnapshotProtocol, age: number | null, peerSample: number): number {
  let c = 50;
  c += Math.min(peerSample, 10) * 2;
  if (peerSample === 0) c -= 12;
  else if (peerSample === 1) c -= 8;
  else if (peerSample === 2) c -= 4;
  if (age === null) c -= 10;
  else if (age >= 730) c += 15;
  else if (age >= 365) c += 10;
  else if (age >= 180) c += 5;
  else if (age < 90) c -= 5;
  if (p.tvl_usd >= 1_000_000_000) c += 10;
  else if (p.tvl_usd >= 100_000_000) c += 6;
  else if (p.tvl_usd >= 50_000_000) c += 3;
  if (p.change_7d === null) c -= 8;
  else if (Math.abs(p.change_7d) > 30) c -= 10;
  else if (Math.abs(p.change_7d) > 15) c -= 5;
  if (p.chains.length === 0) c -= 4;
  return Math.round(clamp(c, 5, 98));
}

/** Why a farmer might start here first, 1..99: momentum, youth, breadth, watchlist status. */
export function opportunityFor(p: SnapshotProtocol, age: number | null, onWatchlist: boolean): number {
  const momentum = clamp(finite(p.change_7d, 0), -30, 50) * 0.6;
  const youth = age === null ? 4 : age < 365 ? 8 : age < 730 ? 3 : 0;
  const breadth = Math.min(p.chains.length, 5) * 2;
  const scalePenalty = p.tvl_usd >= 1_000_000_000 ? -6 : 0;
  return Math.round(clamp(40 + momentum + youth + breadth + (onWatchlist ? 10 : 0) + scalePenalty, 1, 99));
}

/** The multipliers and the implied value one protocol gets under the model. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  stats: PeerStats,
  model: ModelConstants = MODEL,
): { implied: number; growthPct: number; growthMult: number; maturityMult: number; breadthMult: number; peer: number; peerSample: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  const { multiple: peer, sample: peerSample } = peerMultiple(protocol.category, stats, model);
  const growthPct = clamp(finite(protocol.change_7d, 0), model.growth_floor, model.growth_cap);
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const ageForModel = age ?? model.unknown_age_days;
  const maturityMult = model.maturity_floor + (clamp(ageForModel, 0, model.maturity_days) / model.maturity_days) * model.maturity_range;
  const doublings = Math.min(Math.log2(Math.max(1, protocol.chains.length)), model.breadth_max_doublings);
  const breadthMult = 1 + model.breadth_per_doubling * doublings;
  const implied = Math.max(1, Math.round(protocol.tvl_usd * peer * growthMult * maturityMult * breadthMult));
  return { implied, growthPct, growthMult, maturityMult, breadthMult, peer, peerSample, age };
}

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

export interface BoardSummary {
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
}

/** The full ranked board: watchlist first-class, plus every other rankable pre-token protocol. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const stats = peerStats(snapshot, model);
  const index = bySlug(snapshot.protocols);
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar proper: EVERY rankable pre-token protocol below the floor joins the board,
  // so the board is a function of the snapshot alone and a fast-growing small protocol is
  // already ranked the day it appears in the index, not the day a human edits a list.
  // Protocols above the floor that the watchlist rule left out stay out: they are the wrapped,
  // bridged or exchange products of tokens that already trade, not pre-token launches.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd) chosen.set(p.slug, p);
  }
  const watch = new Set(snapshot.watchlist);
  const scored = [...chosen.values()].map((p) => {
    const v = impliedValue(p, snapshot.as_of, stats, model);
    return { p, ...v, confidence: confidenceFor(p, v.age, v.peerSample) };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    implied_value_usd: s.implied,
    model: {
      base_multiple: round4(s.peer),
      peer_multiple: round4(s.peer),
      peer_sample: s.peerSample,
      growth_pct: s.growthPct,
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      breadth_multiplier: round4(s.breadthMult),
      confidence: s.confidence,
      age_days: s.age,
    },
    farm_steps: farmSteps(s.p, s.age, watch.has(s.p.slug)).map(stepText),
  }));
}

export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 250;
  if (p.tvl_usd >= 100_000_000) return 150;
  if (p.tvl_usd >= 50_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('uncollateralized')) return `Supply $${capital} of USDC to a ${name} pool on ${chain} only after reading its underwriting note, and keep the position open.`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain}; if you borrow, borrow at most $${Math.round(capital / 3)} so the health factor stays comfortably above 1.5.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC from ${chain} to one destination chain through ${name}, then make one real transaction with the bridged funds.`;
  if (c.includes('restak')) return `Restake $${capital} of the chain's staking asset through ${name} on ${chain} and keep the restaking receipt in the wallet.`;
  if (c.includes('liquid staking') || c.includes('staking')) return `Stake $${capital} of the chain's staking asset through ${name} and hold the liquid receipt token it issues.`;
  if (c.includes('derivative') || c.includes('perpetual')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged position, never a directional bet sized to chase points.`;
  if (c.includes('dex')) return `Provide $${capital} split across the main pair on ${name} (${chain}) and make two ordinary swaps through the same interface.`;
  if (c.includes('rwa')) return `Complete ${name}'s onboarding on ${chain} and mint or deposit $${capital} of its yield asset, checking the redemption terms first.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} for the position you actually hold elsewhere, and keep the policy active.`;
  if (c.includes('basis')) return `Open the $${capital} basis position ${name} offers on ${chain} exactly as its own guide describes, delta-neutral, and keep it open.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('risk')) return `Deposit $${capital} into one ${name} vault on ${chain}, note which strategy the vault runs, and keep the vault shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain} and hold it in the farming wallet.`;
  if (c.includes('chain')) return `Bridge $${capital} to ${name}'s chain, then use two native apps there so the wallet has real on-chain history.`;
  if (c.includes('payment')) return `Route one real payment of about $${capital} through ${name} and keep the wallet active for a second payment next week.`;
  if (c.includes('leveraged')) return `Open a $${capital} leveraged-farming position on ${name} (${chain}) at its lowest leverage setting and keep it open.`;
  if (c.includes('yield')) return `Deposit $${capital} into ${name}'s main yield position on ${chain} and keep the position open.`;
  if (c.includes('governance')) return `Deposit $${capital} into ${name} on ${chain} and take part in one governance or incentives action it offers.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

function weeklyFor(p: SnapshotProtocol, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp')) return `Each week, add or repay a small amount on ${p.name} so the position shows continuing use, and re-check the health factor.`;
  if (c.includes('dex')) return `Each week, make one ordinary swap on ${p.name} and re-balance the liquidity position if it drifts out of range.`;
  if (c.includes('bridge')) return `Each week, bridge one small amount through ${p.name} in the opposite direction or to a second chain it supports.`;
  if (c.includes('derivative') || c.includes('perpetual')) return `Each week, roll or adjust the small hedged position on ${p.name} once, keeping margin well above its liquidation line.`;
  if (c.includes('staking') || c.includes('restak')) return `Each week, claim any staking rewards on ${p.name} and restake them so the receipt balance keeps growing.`;
  return `Each week, make one qualifying action on ${p.name} (${chain}), such as a deposit, a claim, a swap or a vote, and record it.`;
}

function riskFor(p: SnapshotProtocol): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('bridge')) return `Bridge risk is the position: keep each transfer small, wait for finality on both chains, and never bridge funds you cannot leave idle for a week.`;
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('leveraged')) return `Liquidation risk is the position: keep leverage at the minimum, top up margin early, and close the position rather than averaging into a losing hedge.`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('uncollateralized')) return `Credit and liquidation risk are the position: lend only what you can lock up, and withdraw if the protocol's TVL falls by more than 30% in a week.`;
  if (c.includes('staking') || c.includes('restak')) return `Lock-up and slashing risk are the position: check the unbonding period before staking more, and never stake funds you may need inside it.`;
  if (c.includes('rwa')) return `Redemption risk is the position: confirm how and when the asset can be redeemed before adding, and keep the position small until one redemption completes.`;
  if (c.includes('dex')) return `Impermanent loss is the position: favour the deepest, most stable pair, and exit if the pair's TVL falls by more than 30% in a week.`;
  return `Smart-contract risk is the position: cap this farm at a small share of your funds, and exit if the protocol's TVL falls by more than 30% in a week or its team goes silent.`;
}

/**
 * A protocol's farm plan: seven steps derived from its own record (category, chains, TVL, age,
 * watchlist status), never from a hand-written list of names. Each step states its cost and time.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null, onWatchlist = false): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  return [
    {
      text: `Verify before you fund: open ${p.name}'s official site from its DefiLlama protocol page, match the domain and contract it publishes, and note that its record shows no token as of the snapshot date.`,
      cost: 'nothing, and never pay a third party for access',
      time: '10 minutes',
    },
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm ${p.name} with, and keep its seed phrase offline and separate from your main wallet.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: weeklyFor(p, chain),
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days and keep at least $${Math.round(capital * 0.8)} of it in place, so the activity appears in more than one weekly snapshot${onWatchlist ? ' (this protocol is on the $50M+ watchlist, so consistency matters more than size)' : ''}.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: riskFor(p),
      cost: 'no fee to review, and exiting early is cheaper than a total loss',
      time: '10 minutes a week',
    },
    {
      text: `Keep a farm log (wallet, dates, amounts, transaction hashes) for ${p.name}; if a token or points programme is announced, claim only from the link the protocol itself publishes and never pay to claim.`,
      cost: 'nothing but the log, and never a claim fee',
      time: '5 minutes',
    },
  ];
}

export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

export function radarRow(row: BoardRow, snapshot: Snapshot): RadarRow {
  const p = snapshot.protocols.find((x) => x.slug === row.slug)!;
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    peer_multiple: row.model.peer_multiple,
    peer_sample: row.model.peer_sample,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    breadth_multiplier: row.model.breadth_multiplier,
    confidence: row.model.confidence,
    opportunity: opportunityFor(p, row.age_days, snapshot.watchlist.includes(row.slug)),
    watchlist: snapshot.watchlist.includes(row.slug),
    farm_steps: row.farm_steps,
  };
}

export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const stats = peerStats(snapshot, model);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model: { ...model, global_multiple: round4(stats.global_multiple) },
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map((r) => radarRow(r, snapshot)),
    live,
  };
  return { board, radar };
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
