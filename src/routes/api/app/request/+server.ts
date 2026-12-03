import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '$lib/server/db';
import { getConsumer } from '$lib/server/identity/consumers';
import { getRole } from '$lib/server/identity/roles';
import { createConsumerRequest, createEpisodeRequest } from '$lib/server/consumer/requests';
import type { EpisodePick } from '$lib/server/consumer/tv-picker';
import type { ConsumerRequest } from '$lib/server/consumer/types';
import { logAccess } from '$lib/server/identity/access-log';

const MAX_PICKS = 100;

function parseSeasons(v: unknown): number[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (out.length > MAX_PICKS) throw error(400, 'Too many seasons');
  return out.length ? out : undefined;
}

function parseEpisodes(v: unknown): EpisodePick[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: EpisodePick[] = [];
  for (const p of v as Array<{ season?: unknown; episode?: unknown }>) {
    const season = Number(p?.season); const episode = Number(p?.episode);
    if (Number.isInteger(season) && season >= 0 && Number.isInteger(episode) && episode > 0)
      out.push({ season, episode });
  }
  if (out.length > MAX_PICKS) throw error(400, 'Too many episodes');
  return out.length ? out : undefined;
}

export const POST: RequestHandler = async ({ request, locals, getClientAddress }) => {
  if (!locals.consumer) throw error(401, 'Unauthorized');
  const db = getDb();
  let body: { tmdbId?: number; mediaType?: string; audio?: string; seasons?: unknown; episodes?: unknown };
  try { body = await request.json(); } catch { throw error(400, 'Invalid JSON body'); }
  const tmdbId = Number(body.tmdbId);
  const mediaType = body.mediaType === 'tv' ? 'tv' : 'movie';
  const audio = body.audio === 'ptbr' || body.audio === '4k' ? body.audio : 'original';
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) throw error(400, 'tmdbId required');
  const consumer = getConsumer(db, locals.consumer.id);
  if (!consumer) throw error(401, 'Unauthorized');

  const seasons = mediaType === 'tv' ? parseSeasons(body.seasons) : undefined;
  const episodes = mediaType === 'tv' ? parseEpisodes(body.episodes) : undefined;

  // Episode requests go straight to Sonarr and so skip seerr's approval queue. Only roles
  // whose seerr requests are auto-approved anyway may make them.
  if (episodes) {
    const role = getRole(db, consumer.roleId);
    if (!role || !(role.autoApprove || role.isAdmin)) throw error(403, 'Episode requests need auto-approve');
  }

  const created: ConsumerRequest[] = [];
  // No picks at all → the original whole-show request (seasons: 'all').
  if (seasons || !episodes) created.push(await createConsumerRequest(db, consumer, { tmdbId, mediaType, audio, seasons }));
  if (episodes) created.push(await createEpisodeRequest(db, consumer, { tmdbId, episodes, audio }));

  for (const c of created)
    logAccess(db, {
      consumerId: consumer.id, type: 'request', detail: c.title,
      ip: getClientAddress(), userAgent: request.headers.get('user-agent') ?? undefined
    });
  return json(created.length === 1 ? created[0] : created);
};
