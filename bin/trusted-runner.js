#!/usr/bin/env node
/** CLI: run the trusted verification service. */

import process from 'node:process';
import { startTrustedService } from '../lib/trusted-service.js';

const args = process.argv.slice(2);
const options = { configPath: null, host: '127.0.0.1', port: 8787 };
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--config') options.configPath = args[++index] ?? null;
  else if (arg === '--host') options.host = args[++index] ?? options.host;
  else if (arg === '--port') options.port = Number.parseInt(args[++index] ?? '', 10);
  else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node bin/trusted-runner.js --config <config.json> [--host 127.0.0.1] [--port 8787]');
    process.exit(0);
  } else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (options.configPath === null || !Number.isInteger(options.port)) {
  console.error('Usage: node bin/trusted-runner.js --config <config.json> [--host 127.0.0.1] [--port 8787]');
  process.exit(2);
}

const service = await startTrustedService({ configPath: options.configPath, host: options.host, port: options.port });
console.log(JSON.stringify({ service: 'trusted-verification-runner', url: service.url }));
const stop = async () => {
  await service.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
