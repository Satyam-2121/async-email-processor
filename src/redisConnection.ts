import "dotenv/config";

const port = Number(process.env.REDIS_PORT?.trim() || "6379");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("REDIS_PORT must be an integer between 1 and 65535.");
}

export const redisConnection = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port,
};
