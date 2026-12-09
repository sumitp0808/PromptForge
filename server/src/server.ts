import dotenv from 'dotenv';
import { createApp } from './app.js';
import { loadConfig } from './config/index.js';
import { connect, disconnect, ping } from './db/connection.js';
import { logger } from './logger.js';

dotenv.config({ quiet: true });
const { MONGODB_URI, PORT } = loadConfig();

try {
  await connect(MONGODB_URI);
} catch (error) {
  // Driver error messages can include connection details.
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  logger.error({ errorType }, 'MongoDB connection failed');
  process.exit(1);
}

const app = createApp({ checkDb: ping });
const server = app.listen(PORT, (error) => {
  if (error) {
    logger.error({ err: error, port: PORT }, 'HTTP server failed to listen');
    void disconnect().finally(() => process.exit(1));
    return;
  }

  logger.info({ port: PORT }, 'HTTP server listening');
});

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(() => {
    void disconnect().finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
