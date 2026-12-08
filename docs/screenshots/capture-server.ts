// Starts the real app and the test fixture site together, for the
// screenshot captures in this directory (see capture.py). The app
// runs with a throwaway data directory and a known admin token; the
// fixture site is the same one the test suite uses, so every capture
// shows the real interface reading real (fixture) pages. This file
// is a capture tool, not part of the shipped server.
import { writeFileSync } from 'node:fs';
import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { startFixtureServer } from '../../tests/fixtureServer.js';

const fixture = await startFixtureServer();
const config = {
  ...loadConfig({}),
  hostMinIntervalMs: 0,
  allowPrivateAddresses: true,
  adminToken: 'capture-admin',
  dataDir: '/tmp/pg-capture-data',
};
const app = createApp(config);
app.listen(8931, '127.0.0.1', () => {
  writeFileSync(
    '/tmp/pg-capture-urls.json',
    JSON.stringify({ app: 'http://127.0.0.1:8931', fixture: fixture.baseUrl }),
  );
  console.log('capture server ready');
});
