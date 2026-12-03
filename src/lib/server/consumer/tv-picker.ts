// Season / episode picker for TV requests.
//
// Whole seasons go through seerr (createConsumerRequest with `seasons: number[]`). Seerr has
// no episode-level requests, so single episodes go straight to Sonarr: make sure the series
// exists (added with nothing monitored if new), monitor just the chosen episodes, search them.
//
// Availability comes from Sonarr when it already manages the series — it is the ground truth
// for what is monitored and on disk. Seerr's request records go stale the moment someone
// changes monitoring in Sonarr. Without a Sonarr series, everything not on seerr is 'missing'.

import type { DB } from '../db';
import { listConnections, type Connection } from '../connections';
import { joinUrl, getJsonWithKey, sendJsonWithKey } from '../http';

export type PickStatus = 'available' | 'partial' | 'requested' | 'missing';

export interface PickerSeason {
  seasonNumber: number;
  name: string;
  episodeCount: number;
  airDate?: string;
  status: PickStatus;
}

export interface PickerEpisode {
  episodeNumber: number;
  name: string;
  airDate?: string;
  aired: boolean;
  status: Exclude<PickStatus, 'partial'>;
}

export interface EpisodePick { season: number; episode: number }

// Mirrors seerr.ts PROFILE_MATCH: Pulse matches *arr profiles by name.
const PROFILE_MATCH: Record<string, RegExp> = {
  ptbr: /pt[\s._-]?br/i,
  '4k': /\b4k\b/i
};

function conn(db: DB, type: string): Connection | null {
  return listConnections(db).find((c) => c.type === type && c.enabled) ?? null;
}

function aired(date: string | undefined, nowMs: number): boolean {
  if (!date) return false;
  const t = Date.parse(date);
  return !Number.isNaN(t) && t <= nowMs;
}

async function seerrTv(seerr: Connection, tmdbId: number): Promise<any> {
  return getJsonWithKey(joinUrl(seerr.baseUrl, `/api/v1/tv/${tmdbId}`), seerr.secret);
}

async function sonarrSeries(sonarr: Connection, tvdbId: number): Promise<any | null> {
  const list = await getJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/series', { tvdbId }), sonarr.secret);
  // Some Sonarr builds ignore the tvdbId filter and return every series — match it ourselves.
  return (Array.isArray(list) ? list : []).find((s: any) => Number(s.tvdbId) === tvdbId) ?? null;
}

async function sonarrEpisodes(sonarr: Connection, seriesId: number): Promise<any[]> {
  const eps = await getJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/episode', { seriesId }), sonarr.secret);
  return Array.isArray(eps) ? eps : [];
}

/** Seerr-only season status: mediaInfo.seasons (5 = available, 4 = partial) + active requests. */
function seerrSeasonStatus(tv: any, seasonNumber: number): PickStatus {
  const ms = (tv.mediaInfo?.seasons ?? []).find((s: any) => s.seasonNumber === seasonNumber)?.status;
  if (ms === 5) return 'available';
  if (ms === 4) return 'partial';
  if (typeof ms === 'number' && ms >= 2) return 'requested';
  const requested = (tv.mediaInfo?.requests ?? []).some((r: any) =>
    (r.status === 1 || r.status === 2) && (r.seasons ?? []).some((s: any) => s.seasonNumber === seasonNumber));
  return requested ? 'requested' : 'missing';
}

/** Seasons of a show (specials excluded) with what is already on the server or on its way. */
export async function getSeasons(db: DB, tmdbId: number): Promise<PickerSeason[]> {
  const seerr = conn(db, 'seerr');
  if (!seerr) throw new Error('No seerr connection configured');
  const tv = await seerrTv(seerr, tmdbId);
  const sonarr = conn(db, 'sonarr');
  const tvdbId = Number(tv.externalIds?.tvdbId);
  let eps: any[] | null = null;
  if (sonarr && tvdbId) {
    try {
      const series = await sonarrSeries(sonarr, tvdbId);
      if (series) eps = await sonarrEpisodes(sonarr, series.id);
    } catch { eps = null; /* Sonarr down → fall back to seerr's view */ }
  }
  return (tv.seasons ?? [])
    .filter((s: any) => s.seasonNumber > 0)
    .map((s: any): PickerSeason => {
      let status: PickStatus;
      if (eps) {
        const mine = eps.filter((e) => e.seasonNumber === s.seasonNumber);
        const files = mine.filter((e) => e.hasFile).length;
        if (mine.length && files === mine.length) status = 'available';
        else if (mine.some((e) => e.monitored && !e.hasFile)) status = 'requested';
        else if (files > 0) status = 'partial';
        else status = 'missing';
      } else {
        status = seerrSeasonStatus(tv, s.seasonNumber);
      }
      return {
        seasonNumber: s.seasonNumber, name: s.name ?? `Season ${s.seasonNumber}`,
        episodeCount: Number(s.episodeCount ?? 0), airDate: s.airDate ?? undefined, status
      };
    });
}

/** Episodes of one season, each marked available / requested / missing. */
export async function getEpisodes(db: DB, tmdbId: number, season: number): Promise<PickerEpisode[]> {
  const seerr = conn(db, 'seerr');
  if (!seerr) throw new Error('No seerr connection configured');
  const [tv, s] = await Promise.all([
    seerrTv(seerr, tmdbId),
    getJsonWithKey(joinUrl(seerr.baseUrl, `/api/v1/tv/${tmdbId}/season/${season}`), seerr.secret)
  ]);
  const sonarr = conn(db, 'sonarr');
  const tvdbId = Number(tv.externalIds?.tvdbId);
  const byNum = new Map<number, any>();
  if (sonarr && tvdbId) {
    try {
      const series = await sonarrSeries(sonarr, tvdbId);
      if (series)
        for (const e of await sonarrEpisodes(sonarr, series.id))
          if (e.seasonNumber === season) byNum.set(e.episodeNumber, e);
    } catch { /* no Sonarr view → all 'missing' */ }
  }
  const nowMs = Date.now();
  return (s.episodes ?? []).map((e: any): PickerEpisode => {
    const se = byNum.get(e.episodeNumber);
    const status = se?.hasFile ? 'available' : se?.monitored ? 'requested' : 'missing';
    // Sonarr's air time is exact (UTC); seerr only has the date.
    const airDate = se?.airDateUtc ?? e.airDate ?? undefined;
    return { episodeNumber: e.episodeNumber, name: e.name ?? `Episode ${e.episodeNumber}`, airDate, aired: aired(airDate, nowMs), status };
  });
}

async function pickProfile(sonarr: Connection, seerr: Connection, audio: string | undefined): Promise<number> {
  const profiles = await getJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/qualityprofile'), sonarr.secret);
  const list: Array<{ id: number; name: string }> = Array.isArray(profiles) ? profiles : [];
  const match = PROFILE_MATCH[audio ?? ''];
  const hit = match ? list.find((p) => match.test(String(p.name))) : undefined;
  if (hit) return hit.id;
  // 'original' (or no match) → the profile seerr uses by default, so both paths agree.
  try {
    const servers = await getJsonWithKey(joinUrl(seerr.baseUrl, '/api/v1/service/sonarr'), seerr.secret);
    const server = (Array.isArray(servers) ? servers : []).find((x: any) => x.isDefault) ?? servers?.[0];
    if (server?.activeProfileId != null) return Number(server.activeProfileId);
  } catch { /* fall through */ }
  if (!list.length) throw new Error('Sonarr has no quality profiles');
  return list[0].id;
}

async function rootFolder(sonarr: Connection, seerr: Connection): Promise<string> {
  try {
    const servers = await getJsonWithKey(joinUrl(seerr.baseUrl, '/api/v1/service/sonarr'), seerr.secret);
    const server = (Array.isArray(servers) ? servers : []).find((x: any) => x.isDefault) ?? servers?.[0];
    if (server?.activeDirectory) return String(server.activeDirectory);
  } catch { /* fall through */ }
  const roots = await getJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/rootfolder'), sonarr.secret);
  const path = Array.isArray(roots) ? roots[0]?.path : undefined;
  if (!path) throw new Error('Sonarr has no root folder');
  return String(path);
}

/** Label for a request row: "Show · S02E05" or "Show · S02E05, S02E06" (capped). */
export function episodesLabel(show: string, picks: EpisodePick[]): string {
  const codes = [...picks]
    .sort((a, b) => a.season - b.season || a.episode - b.episode)
    .map((p) => `S${String(p.season).padStart(2, '0')}E${String(p.episode).padStart(2, '0')}`);
  const shown = codes.length > 3 ? `${codes.slice(0, 3).join(', ')} +${codes.length - 3}` : codes.join(', ');
  return `${show} · ${shown}`;
}

/**
 * Request single episodes through Sonarr. Adds the series (nothing monitored) when Sonarr
 * doesn't have it, monitors only the picked episodes, then searches them.
 * Returns the Sonarr episode ids so the poller can tell when they land.
 */
export async function requestEpisodes(
  db: DB, m: { tmdbId: number; episodes: EpisodePick[]; audio?: string }
): Promise<{ title: string; episodeIds: number[] }> {
  const seerr = conn(db, 'seerr');
  const sonarr = conn(db, 'sonarr');
  if (!seerr) throw new Error('No seerr connection configured');
  if (!sonarr) throw new Error('No sonarr connection configured');
  const tv = await seerrTv(seerr, m.tmdbId);
  const tvdbId = Number(tv.externalIds?.tvdbId);
  if (!tvdbId) throw new Error('Show has no TVDB id');

  let series = await sonarrSeries(sonarr, tvdbId);
  if (!series) {
    const found = await getJsonWithKey(
      joinUrl(sonarr.baseUrl, '/api/v3/series/lookup', { term: `tvdb:${tvdbId}` }), sonarr.secret);
    const candidate = (Array.isArray(found) ? found : [])[0];
    if (!candidate) throw new Error('Sonarr could not find the show');
    const [qualityProfileId, rootFolderPath] = await Promise.all([
      pickProfile(sonarr, seerr, m.audio), rootFolder(sonarr, seerr)
    ]);
    series = await sendJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/series'), 'POST', sonarr.secret, {
      ...candidate,
      qualityProfileId, rootFolderPath, monitored: true, seasonFolder: true,
      seasons: (candidate.seasons ?? []).map((s: any) => ({ ...s, monitored: false })),
      addOptions: { monitor: 'none', searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false }
    });
  } else if (!series.monitored) {
    // An unmonitored series never grabs anything, even for monitored episodes.
    series = await sendJsonWithKey(joinUrl(sonarr.baseUrl, `/api/v3/series/${series.id}`), 'PUT', sonarr.secret,
      { ...series, monitored: true });
  }

  const eps = await sonarrEpisodes(sonarr, series.id);
  const wanted = new Set(m.episodes.map((p) => `${p.season}:${p.episode}`));
  const episodeIds = eps.filter((e) => wanted.has(`${e.seasonNumber}:${e.episodeNumber}`)).map((e) => Number(e.id));
  if (!episodeIds.length) throw new Error('None of the picked episodes exist in Sonarr yet');

  await sendJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/episode/monitor'), 'PUT', sonarr.secret,
    { episodeIds, monitored: true });
  await sendJsonWithKey(joinUrl(sonarr.baseUrl, '/api/v3/command'), 'POST', sonarr.secret,
    { name: 'EpisodeSearch', episodeIds });

  return { title: episodesLabel(tv.name ?? `tv #${m.tmdbId}`, m.episodes), episodeIds };
}

/** True when every one of these Sonarr episodes has a file on disk. */
export async function episodesDownloaded(db: DB, episodeIds: number[]): Promise<boolean> {
  const sonarr = conn(db, 'sonarr');
  if (!sonarr || !episodeIds.length) return false;
  const eps = await Promise.all(episodeIds.map((id) =>
    getJsonWithKey(joinUrl(sonarr.baseUrl, `/api/v3/episode/${id}`), sonarr.secret)));
  return eps.every((e: any) => e?.hasFile === true);
}
