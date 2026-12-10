// Setup Env
import "dotenv/config";

import "@/queues/orderExpiration.queue";
import "@/queues/fileCleanup.queue";
import "@/queues/escrow.queue";
import "@/queues/chatNotification.queue";

import http from "http";
import express from "express";

const app = express();
app.set("trust proxy", 1);

const server = http.createServer(app);
const port = process.env.PORT || 4000;

// CORS
import cors from "cors";

app.use(
  cors({
    origin: ALLOWED_ORIGINS,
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
import { ALLOWED_ORIGINS } from "@/config/cors.config";
app.use("/", routes);

const bootstrap = async () => {
  await connectRedis();
  await initSocketServer(server);

  server.listen(port, () => {
    console.log("Running at port: ", port);
  });
};

bootstrap();
