import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '$lib/server/db';
import { getSeasons, getEpisodes } from '$lib/server/consumer/tv-picker';

/**
 * Season / episode picker data for a show.
 *   ?tmdbId=N           → seasons with status
 *   ?tmdbId=N&season=S  → that season's episodes with status
 */
export const GET: RequestHandler = async ({ url, locals }) => {
  if (!locals.consumer) throw error(401, 'Unauthorized');
  const tmdbId = Number(url.searchParams.get('tmdbId'));
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) throw error(400, 'tmdbId required');
  const seasonParam = url.searchParams.get('season');
  try {
    if (seasonParam != null) {
      const season = Number(seasonParam);
      if (!Number.isInteger(season) || season < 0) throw error(400, 'bad season');
      return json(await getEpisodes(getDb(), tmdbId, season));
    }
    return json(await getSeasons(getDb(), tmdbId));
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    throw error(502, 'Could not load seasons');
  }
};
