import { runLauncher } from './launcher.mjs';

// The entry of the portal container (Dockerfile, CMD).
process.exit(await runLauncher());
