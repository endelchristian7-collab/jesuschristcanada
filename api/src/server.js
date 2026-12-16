'use strict';

const { createDb } = require('./db');
const { createApp } = require('./app');
const { runDiscovery, discoveryIntervalHours } = require('./discovery');

async function main() {
  const db = createDb();
  await db.init();

  const app = createApp(db);

  // Discovery engine: run shortly after startup (so a redeploy shares
  // fresh content the same day), then on an interval (default every
  // 4 hours). Set DISCOVERY_ENABLED=0 to disable, or
  // DISCOVERY_INTERVAL_HOURS to change the cadence.
  if (process.env.DISCOVERY_ENABLED !== '0') {
    const hours = discoveryIntervalHours();
    const run = () =>
      runDiscovery(db)
        .then((summary) =>
          console.log(
            `Discovery run: ${summary.added} added, ${summary.skipped} skipped, ` +
              `${summary.errors.length} source errors`
          )
        )
        .catch((err) => console.error('Discovery run failed:', err.message));
    setTimeout(run, 30 * 1000).unref();
    setInterval(run, hours * 60 * 60 * 1000).unref();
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
