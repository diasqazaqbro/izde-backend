import { createApp } from './app.js';
import { config } from './config.js';

const app = await createApp();
// Only this machine: the frontend's proxy is the way in.
await app.listen(config.port, '127.0.0.1');
console.log(`Izde API on http://127.0.0.1:${config.port}`);
