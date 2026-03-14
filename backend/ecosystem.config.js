module.exports = {
  apps: [
    {
      name: 'ras-bingo-backend',
      script: 'src/server.js',
      cwd: './backend',
      instances: 1, // Stick to 1 instance as bot long-polling/sockets prefer singletons
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'development'
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: 3001
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: 'logs/err.log',
      out_file: 'logs/out.log',
      merge_logs: true
    }
  ]
};
