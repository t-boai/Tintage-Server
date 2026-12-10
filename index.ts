// Setup Env
import "dotenv/config";

import http from "http";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";

import "@/queues/orderExpiration.queue";
import "@/queues/fileCleanup.queue";
import "@/queues/escrow.queue";
import "@/queues/chatNotification.queue";

// CORS & Config
import { ALLOWED_ORIGINS } from "@/config/cors.config";
import { connect } from "@/config/database.config";
import { connectRedis } from "@/config/redis.config";
import { initSocketServer } from "@/socket";
import { initHotScoreCronJob } from "@/jobs/updateHotScore.job";
import routes from "@/routes/index";

const app = express();
app.set("trust proxy", 1);

const server = http.createServer(app);
const port = process.env.PORT || 4000;

// CORS
app.use(
  cors({
    origin: ALLOWED_ORIGINS,
    methods: ["GET", "PUT", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-idempotency-key"],
    credentials: true, //Cho phép gửi cookie
  }),
);

// Connect DB
connect();

// khởi tạo cronjob chạy ngầm sau khi connect DB
initHotScoreCronJob();

// Allow send data JSON
app.use(express.json());
app.use(cookieParser());

// Setup Routes
app.use("/", routes);

const bootstrap = async () => {
  await connectRedis();
  await initSocketServer(server);

  server.listen(port, () => {
    console.log("Running at port: ", port);
  });
};

bootstrap();
