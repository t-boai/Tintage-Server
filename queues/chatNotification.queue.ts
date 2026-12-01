import { Queue, Worker, Job } from "bullmq";
import IORedis from "ioredis";

// model
import Conversation from "@/models/conversation.model";
import AccountUser from "@/models/account-user.model";

// config & const & helper
import { redisClient } from "@/config/redis.config";
import { CACHE_KEYS } from "@/constants/cacheKeys";
import { getOfflineChatReminderHtml, sendMail } from "@/helpers/mail.helper";

const redisConnection = new IORedis(process.env.REDIS_URL as string, {
  maxRetriesPerRequest: null,
});

export const CHAT_NOTIFICATION_QUEUE = "chat-notification-queue";

export const chatNotificationQueue = new Queue(CHAT_NOTIFICATION_QUEUE, {
  connection: redisConnection,
});

const chatNotificationWorker = new Worker(
  CHAT_NOTIFICATION_QUEUE,
  async (job: Job) => {
    const { conversationId, shopId, buyerName } = job.data as {
      conversationId: string;
      shopId: string;
      buyerName: string;
    };

    // Kiểm tra nếu Shop đã online trở lại thì bỏ qua không gửi email
    const activeSockets = await redisClient.sCard(
      CACHE_KEYS.chatUserSockets(shopId),
    );
    if (activeSockets > 0) return;

    // Kiểm tra cuộc hội thoại vẫn còn tin nhắn chưa đọc của Shop
    const conversation = await Conversation.findById(conversationId)
      .select("unreadCountShop lastMessage")
      .lean();

    if (!conversation || conversation.unreadCountShop <= 0) return;

    const shop = await AccountUser.findOne({
      _id: shopId,
      deleted: false,
      isActive: true,
    })
      .select("email fullName")
      .lean();

    if (!shop?.email) return;

    const chatUrl = `${process.env.FRONTEND_URL || "http://localhost:3000"}/messages?convId=${conversationId}`;
    const html = getOfflineChatReminderHtml(
      shop.fullName,
      buyerName,
      conversation.lastMessage || "Bạn có tin nhắn mới",
      chatUrl,
    );

    await sendMail(
      shop.email,
      `[Tintage] Khách hàng ${buyerName} vừa nhắn tin cho Shop của bạn`,
      html,
    );
  },
  {
    connection: redisConnection,
    concurrency: 5,
    drainDelay: 60000,
    skipStalledCheck: true,
  },
);

chatNotificationWorker.on("failed", (job, err) => {
  console.error(
    `[ChatNotification Worker] Job ${job?.id} thất bại:`,
    err.message,
  );
});
