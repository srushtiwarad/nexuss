require('dotenv').config();
const { connectDB, disconnectDB } = require('../config/database');
const { connectRedis, disconnectRedis } = require('../config/redis');

beforeAll(async () => {
  await connectDB();
  await connectRedis();
});

afterAll(async () => {
  await disconnectDB();
  await disconnectRedis();
});
