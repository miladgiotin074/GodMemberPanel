import Redis from "ioredis";
import { config } from "../config";

export const createRedis = () =>
  new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });

export const redis = createRedis();
