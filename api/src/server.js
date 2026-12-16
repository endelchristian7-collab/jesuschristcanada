'use strict';

const { createDb } = require('./db');
const { createApp } = require('./app');
const { startDiscoveryScheduler } = require('./discovery');

async function main() {
  const db = createDb();
  await db.init();

  const app = createApp(db);

  // Discovery engine, two cadences (Endel, 2026-12-16): Feed (first
  // page) every 1 hour, Media library every 10 minutes (tiny
  // rotating runs), plus a media run shortly after startup. Set
  // DISCOVERY_ENABLED=0 to disable, DISCOVERY_MEDIA_INTERVAL_MINUTES
  // / DISCOVERY_FEED_INTERVAL_HOURS to change the cadences (legacy
  // DISCOVERY_MEDIA_INTERVAL_HOURS / DISCOVERY_INTERVAL_HOURS still
  // work when the minutes variable is unset).
  if (process.env.DISCOVERY_ENABLED !== '0') {
    const { feedHours, mediaMinutes } = startDiscoveryScheduler(db);
    console.log(
      `Discovery scheduler: feed every ${feedHours}h, media every ${mediaMinutes}min`
    );
  }
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(
      `JESUS website API listening on port ${port} (database: ${db.kind}, ` +
        `stripe: ${process.env.STRIPE_SECRET_KEY ? 'configured' : 'not configured'})`
    );
  });
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
