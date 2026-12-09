// PM2 process file for the Hostinger VPS.
// Start:   pm2 start deploy/ecosystem.config.js
// Restart: pm2 restart thekitchen      Logs: pm2 logs thekitchen
// Settings are read from the .env file next to server.js (Node 22 --env-file).
const path = require('path');

const appDir = path.resolve(__dirname, '..');

module.exports = {
  apps: [
    {
      name: 'thekitchen',
      cwd: appDir,
      script: 'server.js',
      node_args: `--env-file=${path.join(appDir, '.env')}`,
      // One process: the reminder scheduler and login lockouts live in memory.
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '600M',
      time: true,
      out_file: path.join(appDir, 'logs', 'app.log'),
      error_file: path.join(appDir, 'logs', 'error.log'),
    },
  ],
};
