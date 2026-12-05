import { PORT, HOST } from './config.js';
import { createStudioApp } from './app.js';

const { server, close } = createStudioApp();

server.listen(PORT, HOST, () => {
  console.log(`PS-WEB-03 Collaborative Canvas Backend listening on http://${HOST}:${PORT}`);
  console.log(`JSON WebSocket endpoint: ws://${HOST}:${PORT}/ws`);
  console.log(`SyncSpace y-websocket rooms: ws://${HOST}:${PORT}/<roomId>`);
});

process.on('SIGINT', () => {
  close();
  process.exit(0);
});
process.on('SIGTERM', () => {
  close();
  process.exit(0);
});
