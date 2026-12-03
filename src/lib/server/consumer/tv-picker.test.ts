import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { openDb, migrate, type DB } from '../db';
import { createConnection } from '../connections';
import * as http from '../http';
import { getSeasons, getEpisodes, requestEpisodes, episodesLabel } from './tv-picker';
import { createConsumerRequest, createEpisodeRequest, syncEpisodeRequests } from './requests';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:'); migrate(db);
  createConnection(db, { type: 'seerr', name: 'SE', baseUrl: 'http://se', secret: 'K', options: {} });
  createConnection(db, { type: 'sonarr', name: 'SO', baseUrl: 'http://so', secret: 'S', options: {} });
  const roleId = db.prepare(
    `insert into roles (name, allow_list, monthly_token_cap, auto_approve, seerr_quota, is_admin, editable, created_at) values (?,?,?,?,?,?,?,?)`
  ).run('Viewer', '[]', null, 1, '{}', 0, 1, Date.now()).lastInsertRowid;
  db.prepare(
    `insert into consumer_users (id, role_id, display_name, language, status, created_at) values (7,?,?,?,?,?)`
  ).run(roleId, 'Ana', 'en', 'active', Date.now());
});
afterEach(() => vi.restoreAllMocks());

const TV = {
  name: 'Dexter: Resurrection', externalIds: { tvdbId: 452595 },
  seasons: [
    { seasonNumber: 0, name: 'Specials', episodeCount: 3 },
    { seasonNumber: 1, name: 'Season 1', episodeCount: 2 },
    { seasonNumber: 2, name: 'Season 2', episodeCount: 3 }
  ],
  mediaInfo: { status: 3, seasons: [], requests: [{ status: 2, seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }] }] }
};
const EPS = [
  { id: 11, seasonNumber: 1, episodeNumber: 1, hasFile: true, monitored: false },
  { id: 12, seasonNumber: 1, episodeNumber: 2, hasFile: true, monitored: false },
  { id: 21, seasonNumber: 2, episodeNumber: 1, hasFile: false, monitored: false },
  { id: 22, seasonNumber: 2, episodeNumber: 2, hasFile: false, monitored: true, airDateUtc: '2026-11-09T01:00:00Z' },
  { id: 23, seasonNumber: 2, episodeNumber: 3, hasFile: false, monitored: false, airDateUtc: '2999-01-01T01:00:00Z' }
];

function routeGet(over: Record<string, unknown> = {}) {
  return vi.spyOn(http, 'getJsonWithKey').mockImplementation(async (url: string) => {
    const u = new URL(url);
    for (const [k, v] of Object.entries(over)) if (u.pathname === k) return v as any;
    if (u.pathname === '/api/v1/tv/500') return TV as any;
    if (u.pathname === '/api/v1/tv/500/season/2')
      return { episodes: [1, 2, 3].map((n) => ({ episodeNumber: n, name: `E${n}`, airDate: '2026-11-01' })) } as any;
    if (u.pathname === '/api/v3/series') return [{ id: 23, tvdbId: 452595, monitored: true }] as any;
    if (u.pathname === '/api/v3/episode') return EPS as any;
    throw new Error(`unexpected GET ${u.pathname}`);
  });
}

describe('tv picker', () => {
  it('season status comes from Sonarr when it manages the show (not stale seerr requests)', async () => {
    routeGet();
    const s = await getSeasons(db, 500);
    expect(s.map((x) => [x.seasonNumber, x.status])).toEqual([[1, 'available'], [2, 'requested']]);
  });

  it('falls back to seerr requests when Sonarr does not have the show', async () => {
    routeGet({ '/api/v3/series': [] });
    const s = await getSeasons(db, 500);
    expect(s.map((x) => x.status)).toEqual(['requested', 'requested']);
  });

  it('episodes carry Sonarr status and exact air time', async () => {
    routeGet();
    const e = await getEpisodes(db, 500, 2);
    expect(e.map((x) => [x.episodeNumber, x.status, x.aired])).toEqual([
      [1, 'missing', true], [2, 'requested', true], [3, 'missing', false]
    ]);
  });

  it('requestEpisodes on an existing series monitors only the picks and searches them', async () => {
    routeGet();
    const send = vi.spyOn(http, 'sendJsonWithKey').mockResolvedValue({} as any);
    const r = await requestEpisodes(db, { tmdbId: 500, episodes: [{ season: 2, episode: 1 }] });
    expect(r.episodeIds).toEqual([21]);
    expect(r.title).toBe('Dexter: Resurrection · S02E01');
    expect(send).toHaveBeenCalledWith('http://so/api/v3/episode/monitor', 'PUT', 'S', { episodeIds: [21], monitored: true });
    expect(send).toHaveBeenCalledWith('http://so/api/v3/command', 'POST', 'S', { name: 'EpisodeSearch', episodeIds: [21] });
    expect(send.mock.calls.some(([u]) => String(u).endsWith('/api/v3/series'))).toBe(false);
  });

  it('requestEpisodes adds a new series with nothing monitored, using the PT-BR profile', async () => {
    let added = false;
    vi.spyOn(http, 'getJsonWithKey').mockImplementation(async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/v1/tv/500') return TV as any;
      if (u.pathname === '/api/v3/series') return (added ? [{ id: 99, tvdbId: 452595 }] : []) as any;
      if (u.pathname === '/api/v3/series/lookup')
        return [{ title: 'Dexter: Resurrection', tvdbId: 452595, seasons: [{ seasonNumber: 1, monitored: true }] }] as any;
      if (u.pathname === '/api/v3/qualityprofile') return [{ id: 7, name: 'Standard 1080p' }, { id: 8, name: 'Standard 1080p (PT-BR)' }] as any;
      if (u.pathname === '/api/v1/service/sonarr') return [{ id: 0, isDefault: true, activeProfileId: 7, activeDirectory: '/data/media/tv' }] as any;
      if (u.pathname === '/api/v3/episode') return [{ id: 501, seasonNumber: 2, episodeNumber: 5 }] as any;
      throw new Error(`unexpected GET ${u.pathname}`);
    });
    const send = vi.spyOn(http, 'sendJsonWithKey').mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v3/series')) { added = true; return { id: 99, monitored: true } as any; }
      return {} as any;
    });
    const r = await requestEpisodes(db, { tmdbId: 500, episodes: [{ season: 2, episode: 5 }], audio: 'ptbr' });
    expect(r.episodeIds).toEqual([501]);
    const add = send.mock.calls.find(([u]) => String(u).endsWith('/api/v3/series'))!;
    expect(add[3]).toMatchObject({
      qualityProfileId: 8, rootFolderPath: '/data/media/tv', monitored: true,
      seasons: [{ seasonNumber: 1, monitored: false }],
      addOptions: { monitor: 'none', searchForMissingEpisodes: false }
    });
  });

  it('labels many episodes compactly', () => {
    const picks = [5, 1, 2, 3].map((episode) => ({ season: 2, episode }));
    expect(episodesLabel('Show', picks)).toBe('Show · S02E01, S02E02, S02E03 +1');
  });
});

describe('requests with picks', () => {
  it('sends the picked seasons to seerr instead of "all"', async () => {
    const send = vi.spyOn(http, 'sendJsonWithKey').mockResolvedValue({ id: 9 } as any);
    vi.spyOn(http, 'getJsonWithKey').mockResolvedValue({ name: 'Severance' } as any);
    await createConsumerRequest(db, { id: 7, seerrUserId: 42 }, { tmdbId: 200, mediaType: 'tv', seasons: [2] });
    expect(send).toHaveBeenCalledWith(expect.any(String), 'POST', 'K',
      { mediaType: 'tv', mediaId: 200, userId: 42, seasons: [2] });
  });

  it('episode request rows flip to available once every episode has a file', async () => {
    routeGet();
    vi.spyOn(http, 'sendJsonWithKey').mockResolvedValue({} as any);
    const r = await createEpisodeRequest(db, { id: 7 }, { tmdbId: 500, episodes: [{ season: 2, episode: 1 }] });
    expect(r.status).toBe('processing');
    expect(r.seerrRequestId).toBeNull();

    vi.restoreAllMocks();
    let hasFile = false;
    vi.spyOn(http, 'getJsonWithKey').mockImplementation(async () => ({ id: 21, hasFile }) as any);
    expect(await syncEpisodeRequests(db)).toEqual([]);
    hasFile = true;
    const flipped = await syncEpisodeRequests(db);
    expect(flipped.map((f) => f.title)).toEqual(['Dexter: Resurrection · S02E01']);
    expect(await syncEpisodeRequests(db)).toEqual([]); // already available → not re-checked
  });
});
