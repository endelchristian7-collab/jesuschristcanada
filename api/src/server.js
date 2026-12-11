'use strict';

const { createDb } = require('./db');
const { createApp } = require('./app');

async function main() {
  const db = createDb();
  await db.init();

  const app = createApp(db);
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
