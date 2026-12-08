import { createApp } from './app.js';
import { ConfigError, loadConfig, type AppConfig } from './config.js';

// Configuration is validated before anything starts. An invalid value
// stops the process with one plain line naming the variable and the
// values it accepts; there is no stack trace and no silent fallback
// to a default the operator did not choose.
let config: AppConfig;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`PageGlean did not start. ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const app = createApp(config);

app.listen(config.port, () => {
  console.log(`PageGlean listening on http://localhost:${config.port}`);
  if (config.allowPrivateAddresses) {
    console.log('Warning: PAGEGLEAN_ALLOW_PRIVATE is set, so private and loopback addresses can be fetched.');
  }
  if (config.allowBenchmarkRange) {
    console.log('Warning: PAGEGLEAN_ALLOW_BENCHMARKING is set, so addresses in 198.18.0.0/15 can be fetched.');
  }
  if (config.requireKeys) {
    console.log('API keys are required: every /api data endpoint needs a pg- key with the matching scope.');
  } else if (config.adminToken) {
    console.log('API keys are available but not required. Set PAGEGLEAN_REQUIRE_KEYS=1 to require them.');
  }
});
