import 'dotenv/config';
import { initDb } from '../src/db.js';
import { getArticlesNeedingRefresh } from '../src/api/articles-refresh.js';
import { refreshRelatedArticles } from '../src/api/articles.js';

const USER_ID = 1;
const CONCURRENCY = 3;
const EPOCH = new Date(0);

async function main() {
  initDb();
  // staleBefore=epoch 且没有缓存记录的文章会被选中
  const ids = await getArticlesNeedingRefresh(USER_ID, {
    limit: 100000,
    staleBefore: EPOCH,
  });
  console.log(`missing related caches: ${ids.length}`);

  let ok = 0;
  let failed = 0;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const chunk = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      chunk.map((id) => refreshRelatedArticles(id, USER_ID, 5))
    );
    for (const r of results) {
      if (r.status === 'fulfilled') ok++;
      else {
        failed++;
        console.error('[backfill-related] failed:', r.reason?.message || String(r.reason));
      }
    }
    if ((i + CONCURRENCY) % 300 < CONCURRENCY) {
      console.log(`progress ${Math.min(i + CONCURRENCY, ids.length)} / ${ids.length} ok=${ok} failed=${failed}`);
    }
  }

  console.log(JSON.stringify({ total: ids.length, ok, failed }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
