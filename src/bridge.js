import { startStandalone } from './launcher/standalone.mjs';

process.exitCode = await startStandalone();
