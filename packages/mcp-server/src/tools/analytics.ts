import { z } from 'zod';

export const channelQuery = z.object({
  videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
});
export async function audienceRetention(
  q: z.infer<typeof channelQuery>,
  token: string | undefined,
  request = fetch,
) {
  if (!token) throw Error('Set YOUTUBE_ANALYTICS_TOKEN on the server for authorized read-only reports');
  if (q.startDate > q.endDate) throw Error('Invalid date range');
  const url = new URL('https://youtubeanalytics.googleapis.com/v2/reports');
  url.search = new URLSearchParams({
    ids: 'channel==MINE',
    filters: 'video==' + q.videoId,
    dimensions: 'elapsedVideoTimeRatio',
    metrics: 'audienceWatchRatio',
    startDate: q.startDate,
    endDate: q.endDate,
  }).toString();
  const response = await request(url, {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  if (!response.ok) throw Error('YouTube Analytics HTTP ' + response.status);
  const report = z
    .object({ columnHeaders: z.array(z.object({ name: z.string() })), rows: z.array(z.array(z.number())).min(1) })
    .parse(await response.json());
  const index = (key: string) => report.columnHeaders.findIndex((c) => c.name === key);
  const time = index('elapsedVideoTimeRatio'),
    ratio = index('audienceWatchRatio');
  if (time < 0 || ratio < 0) throw Error('Unexpected retention columns');
  return report.rows
    .sort((a, b) => a[time] - b[time])
    .map((row) => {
      const to = row[time];
      if (!(to > 0 && to <= 1 && row[ratio] >= 0)) throw Error('Invalid report bucket');
      return { from: Math.max(0, Math.round((to - 0.01) * 1e6) / 1e6), to, ratio: row[ratio] };
    });
}
