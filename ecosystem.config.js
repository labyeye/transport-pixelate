module.exports = {
  apps: [
    {
      name: "transport-pixelate",
      cwd: "./backend",
      script: "src/server.js",
      kill_timeout: 10000,
      listen_timeout: 5000,
      max_memory_restart: "512M",
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
