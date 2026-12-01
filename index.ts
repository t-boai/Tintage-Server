// Setup Env
import "dotenv/config";

import "@/queues/orderExpiration.queue";
import "@/queues/fileCleanup.queue";
import "@/queues/escrow.queue";
import "@/queues/chatNotification.queue";

import http from "http";
import express from "express";

const app = express();
const server = http.createServer(app);
const port = 4000;

// CORS
import cors from "cors";
app.use(
  cors({
    origin: "http://localhost:3000",
    methods: ["GET", "PUT", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-idempotency-key"],
    credentials: true, //Cho phép gửi cookie
  }),
);

// Connect DB
import { connect } from "@/config/database.config";
connect();

// redis
import { connectRedis } from "@/config/redis.config";
import { initSocketServer } from "@/socket";

// khởi tạo cronjob chạy ngầm sau khi connect DB
import { initHotScoreCronJob } from "@/jobs/updateHotScore.job";
initHotScoreCronJob();

// Allow send data JSON
app.use(express.json());

import cookieParser from "cookie-parser";
app.use(cookieParser());

// Setup Routes
import routes from "@/routes/index";
app.use("/", routes);

const bootstrap = async () => {
  await connectRedis();
  await initSocketServer(server);

  server.listen(port, () => {
    console.log("Running at port: ", port);
  });
};

bootstrap();
