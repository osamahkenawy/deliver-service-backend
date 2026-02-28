module.exports = {
  apps: [
    {
      name: 'delivery-backend',
      script: 'src/index.js',
      cwd: '/var/www/delivery/backend',
      env: {
        NODE_ENV: 'production',
      },
      env_file: '/var/www/delivery/backend/.env',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: '/var/www/delivery/logs/error.log',
      out_file: '/var/www/delivery/logs/out.log',
      merge_logs: true,
    },
  ],
};
