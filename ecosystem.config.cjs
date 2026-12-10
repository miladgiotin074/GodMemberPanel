module.exports = {
  apps: [
    {
      name: "gmp-api",
      cwd: "./apps/api",
      script: "dist/index.js",
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      kill_timeout: 15000,
      max_memory_restart: "1G",
      env: {
        NODE_ENV: "production",
      },
    },
    {
      name: "gmp-worker",
      cwd: "./apps/worker",
      script: "dist/index.js",
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      // graceful drain: turns finish their request, accounts leave their groups
      kill_timeout: 120000,
      max_memory_restart: "1500M",
      env: {
        NODE_ENV: "production",
      },
    },
    {
      name: "gmp-web",
      cwd: "./apps/web",
      script: "node_modules/next/dist/bin/next",
      args: "start -H 127.0.0.1 -p 3000",
      max_memory_restart: "1G",
      instances: 1,
      autorestart: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
