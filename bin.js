#!/usr/bin/env node
process.env.PM2_MONITOR_DIR ??= process.cwd();
await import('./pm2-monitor.js');
