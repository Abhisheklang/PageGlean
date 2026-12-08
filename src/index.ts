import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = createApp(config);

app.listen(config.port, () => {
  console.log(`PageGlean listening on http://localhost:${config.port}`);
  if (config.allowPrivateAddresses) {
    console.log('Warning: PAGEGLEAN_ALLOW_PRIVATE is set, so private and loopback addresses can be fetched.');
  }
  if (config.allowBenchmarkRange) {
    console.log('Warning: PAGEGLEAN_ALLOW_BENCHMARKING is set, so addresses in 198.18.0.0/15 can be fetched.');
  }
});
