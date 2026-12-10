import { Server as HttpServer } from "http";
import { randomUUID } from "node:crypto";

// socket
import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";

// jwt & z
import jwt from "jsonwebtoken";
import { z } from "zod";

// mongoose
import mongoose from "mongoose";

// config & const
import { redisClient } from "@/config/redis.config";
import { CACHE_KEYS, CACHE_TTL } from "@/constants/cacheKeys";

// models
import Conversation from "@/models/conversation.model";
import Message from "@/models/message.model";
import AccountUser from "@/models/account-user.model";

// queue
import { chatNotificationQueue } from "@/queues/chatNotification.queue";
import { fileCleanupQueue } from "@/queues/fileCleanup.queue";
import { ALLOWED_ORIGINS } from "@/config/cors.config";

interface AuthenticatedSocket extends Socket {
  userId?: string;
}

interface CachedMembers {
  buyerId: string;
  shopId: string;
}

const RATE_LIMIT_MAX_MESSAGES = 15;

const sendMessageSchema = z
  .object({
    conversationId: z
      .string()
      .refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "conversationId không hợp lệ",
      }),
    clientMessageId: z.string().uuid("clientMessageId phải là UUID v4"),
    messageType: z.enum(["text", "image"]).default("text"),
    content: z.string().max(2000).optional().default(""),
    mediaUrl: z.string().url().optional().or(z.literal("")).default(""),
    mediaPublicId: z.string().optional().default(""),
    productRef: z
      .object({
        productId: z.string(),
        name: z.string(),
        price: z.number(),
        image: z.string(),
        slug: z.string(),
      })
      .nullable()
      .optional(),
  })
  .refine(
    (data) =>
      (data.messageType === "text" && data.content.trim().length > 0) ||
      (data.messageType === "image" &&
        data.mediaUrl.length > 0 &&
        data.mediaPublicId.length > 0),
    { message: "Nội dung tin nhắn hoặc hình ảnh không hợp lệ" },
  );

// Sliding Window Rate Limiter trên Redis Sorted Set
const checkMessageRateLimit = async (userId: string): Promise<boolean> => {
  const key = CACHE_KEYS.chatRateLimit(userId);
  const now = Date.now();
  const windowStart = now - CACHE_TTL.CHAT_RATE_WINDOW * 1000;

  const multi = redisClient.multi();
  multi.zRemRangeByScore(key, 0, windowStart);
  multi.zCard(key);
  multi.zAdd(key, { score: now, value: `${now}-${randomUUID()}` });
  multi.expire(key, CACHE_TTL.CHAT_RATE_WINDOW);

  const results = await multi.exec();
  const currentCount = Number(results?.[1] || 0);
  return currentCount < RATE_LIMIT_MAX_MESSAGES;
};

// Helper lấy & cache thành viên cuộc hội thoại)
const getConversationMembers = async (
  conversationId: string,
): Promise<CachedMembers | null> => {
  const cacheKey = CACHE_KEYS.chatConvMembers(conversationId);
  const cached = await redisClient.get(cacheKey);
  if (cached) {
    return JSON.parse(cached) as CachedMembers;
  }

  const conv = await Conversation.findById(conversationId)
    .select("buyerId shopId")
    .lean();
  if (!conv) return null;

  const members: CachedMembers = {
    buyerId: conv.buyerId.toString(),
    shopId: conv.shopId.toString(),
  };

  await redisClient.set(cacheKey, JSON.stringify(members), {
    EX: CACHE_TTL.CHAT_CONV_MEMBERS,
  });

  return members;
};

export const initSocketServer = async (httpServer: HttpServer) => {
  const io = new Server(httpServer, {
    cors: {
      origin: ALLOWED_ORIGINS,
      methods: ["GET", "POST"],
      credentials: true,
    },
    maxHttpBufferSize: 1e5, // Giới hạn 100KB chống payload flooding
  });

  // Kết nối Redis Pub/Sub Adapter để scale đa instance
  const pubClient = redisClient.duplicate();
  const subClient = redisClient.duplicate();
  await Promise.all([pubClient.connect(), subClient.connect()]);
  io.adapter(createAdapter(pubClient, subClient));

  // Middleware xác thực JWT Handshake
  io.use((socket: AuthenticatedSocket, next) => {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.split(" ")[1];

    if (!token) {
      return next(new Error("UNAUTHORIZED"));
    }

    try {
      const decoded = jwt.verify(
        token,
        process.env.JWT_ACCESS_SECRET as string,
      ) as { id: string };
      socket.userId = decoded.id;
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", async (socket: AuthenticatedSocket) => {
    const currentUserId = socket.userId!;
    const socketSetKey = CACHE_KEYS.chatUserSockets(currentUserId);

    // Ép socket tham gia duy nhất room cá nhân & ghi nhận Online Presence đa tab
    socket.join(`user:${currentUserId}`);
    await redisClient.sAdd(socketSetKey, socket.id);
    await redisClient.expire(socketSetKey, CACHE_TTL.CHAT_SOCKET_SET);

    // Gửi tin nhắn
    socket.on("send_message", async (rawPayload: unknown, callback) => {
      try {
        // Sliding Window Rate Limit
        const isAllowed = await checkMessageRateLimit(currentUserId);
        if (!isAllowed) {
          return callback?.({
            status: "error",
            code: "RATE_LIMIT_EXCEEDED",
            message:
              "Bạn gửi tin nhắn quá nhanh, vui lòng thử lại sau vài giây.",
          });
        }

        const parsed = sendMessageSchema.safeParse(rawPayload);
        if (!parsed.success) {
          return callback?.({
            status: "error",
            message: parsed.error.issues[0]?.message || "Dữ liệu không hợp lệ",
          });
        }

        const {
          conversationId,
          clientMessageId,
          messageType,
          content,
          mediaUrl,
          mediaPublicId,
          productRef,
        } = parsed.data;

        // Check quyền thành viên & tự xác định receiverId từ Server
        const members = await getConversationMembers(conversationId);
        if (
          !members ||
          (members.buyerId !== currentUserId &&
            members.shopId !== currentUserId)
        ) {
          return callback?.({
            status: "error",
            message: "Bạn không có quyền truy cập cuộc hội thoại này",
          });
        }

        // Chống spoofing ảnh từ thư mục của cuộc hội thoại khác
        if (
          messageType === "image" &&
          !mediaPublicId.startsWith(`CHAT/conv_${conversationId}/`)
        ) {
          return callback?.({
            status: "error",
            message: "Đường dẫn hình ảnh không thuộc cuộc hội thoại này",
          });
        }

        const isSenderBuyer = members.buyerId === currentUserId;
        const receiverId = isSenderBuyer ? members.shopId : members.buyerId;

        // Chống gửi trùng khi retry mạng (Idempotency)
        const idemKey = CACHE_KEYS.chatIdempotency(clientMessageId);
        const isFirstAttempt = await redisClient.set(idemKey, "1", {
          NX: true,
          EX: CACHE_TTL.CHAT_IDEMPOTENCY,
        });

        if (!isFirstAttempt) {
          const existingMsg = await Message.findOne({ clientMessageId }).lean();
          return callback?.({ status: "ok", data: existingMsg });
        }

        const newMessage = await Message.create({
          conversationId,
          senderId: currentUserId,
          receiverId,
          clientMessageId,
          messageType,
          content: content.trim(),
          mediaUrl,
          mediaPublicId,
          productRef: productRef
            ? {
                ...productRef,
                productId: new mongoose.Types.ObjectId(productRef.productId),
              }
            : null,
        });

        // Cập nhật Conversation & tăng unreadCount tương ứng
        const now = new Date();
        const lastMsgPreview =
          messageType === "image" ? "[Hình ảnh]" : content.trim();
        const incField = isSenderBuyer
          ? { unreadCountShop: 1 }
          : { unreadCountBuyer: 1 };

        await Conversation.findByIdAndUpdate(conversationId, {
          $set: {
            lastMessage: lastMsgPreview,
            lastSenderId: currentUserId,
            lastMessageAt: now,
          },
          $inc: incField,
        });

        // Tăng tổng badge chưa đọc trên Redis cho người nhận
        await redisClient.incr(CACHE_KEYS.chatUnreadTotal(receiverId));

        // Phản hồi Ack cho người gửi
        callback?.({ status: "ok", data: newMessage });

        // Đẩy tin nhắn real-time sang room người nhận
        io.to(`user:${receiverId}`).emit("new_message", {
          conversationId,
          message: newMessage,
          lastMessage: lastMsgPreview,
          lastSenderId: currentUserId,
          lastMessageAt: now,
        });

        // Nếu Buyer nhắn cho Shop và Shop đang Offline -> Hẹn 5 phút gửi email nhắc
        if (isSenderBuyer) {
          const shopOnlineSockets = await redisClient.sCard(
            CACHE_KEYS.chatUserSockets(receiverId),
          );
          if (shopOnlineSockets === 0) {
            const buyer = await AccountUser.findById(currentUserId)
              .select("fullName")
              .lean();

            await chatNotificationQueue.add(
              "offline-chat-reminder",
              {
                conversationId,
                shopId: receiverId,
                buyerName: buyer?.fullName || "Khách hàng",
              },
              {
                jobId: `offline-email:${conversationId}`,
                delay: 5 * 60 * 1000,
                removeOnComplete: true,
                removeOnFail: true,
              },
            );
          }
        }
      } catch (error) {
        console.error("[Socket send_message Error]:", error);
        callback?.({
          status: "error",
          message: "Lỗi hệ thống khi gửi tin nhắn",
        });
      }
    });

    // Sự kiện đánh dấu đã đọc
    socket.on(
      "mark_as_read",
      async (payload: { conversationId?: string }, callback) => {
        try {
          const conversationId = payload?.conversationId;
          if (
            !conversationId ||
            !mongoose.Types.ObjectId.isValid(conversationId)
          ) {
            return callback?.({ status: "error" });
          }

          const members = await getConversationMembers(conversationId);
          if (
            !members ||
            (members.buyerId !== currentUserId &&
              members.shopId !== currentUserId)
          ) {
            return callback?.({ status: "error" });
          }

          const isReaderBuyer = members.buyerId === currentUserId;
          const otherUserId = isReaderBuyer ? members.shopId : members.buyerId;
          const resetField = isReaderBuyer
            ? { unreadCountBuyer: 0 }
            : { unreadCountShop: 0 };

          const conv = await Conversation.findByIdAndUpdate(
            conversationId,
            { $set: resetField },
            { new: false },
          ).lean();

          if (conv) {
            const clearedCount = isReaderBuyer
              ? conv.unreadCountBuyer
              : conv.unreadCountShop;

            if (clearedCount > 0) {
              const totalKey = CACHE_KEYS.chatUnreadTotal(currentUserId);
              const remaining = await redisClient.decrBy(
                totalKey,
                clearedCount,
              );
              if (remaining < 0) {
                await redisClient.set(totalKey, "0");
              }
            }
          }

          await Message.updateMany(
            { conversationId, receiverId: currentUserId, isRead: false },
            { $set: { isRead: true } },
          );

          // Nếu Shop đã đọc tin nhắn -> Hủy job gửi email nhắc nhở (nếu chưa tới 5 phút)
          if (!isReaderBuyer) {
            await chatNotificationQueue
              .remove(`offline-email:${conversationId}`)
              .catch(() => {});
          }

          io.to(`user:${otherUserId}`).emit("messages_read", {
            conversationId,
            readBy: currentUserId,
            readAt: new Date(),
          });

          callback?.({ status: "ok" });
        } catch (error) {
          console.error("[Socket mark_as_read Error]:", error);
          callback?.({ status: "error" });
        }
      },
    );

    // Sự kiện hủy ảnh đã upload lên Cloudinary nhưng user bấm X xóa trước khi gửi
    socket.on(
      "cancel_uploaded_image",
      async (payload: { conversationId?: string; mediaPublicId?: string }) => {
        try {
          const { conversationId, mediaPublicId } = payload || {};
          if (!conversationId || !mediaPublicId) return;

          const members = await getConversationMembers(conversationId);
          if (
            !members ||
            (members.buyerId !== currentUserId &&
              members.shopId !== currentUserId)
          ) {
            return;
          }

          if (mediaPublicId.startsWith(`CHAT/conv_${conversationId}/`)) {
            await fileCleanupQueue.add(
              "cleanup-chat-image",
              { publicId: mediaPublicId },
              { removeOnComplete: true },
            );
          }
        } catch (error) {
          console.error("[Socket cancel_uploaded_image Error]:", error);
        }
      },
    );

    // Kiểm tra trạng thái Online thực tế của đối phương qua Redis Set
    socket.on(
      "check_online",
      async (payload: { targetUserId?: string }, callback) => {
        try {
          const targetUserId = payload?.targetUserId;
          if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
            return callback?.({ isOnline: false });
          }
          const count = await redisClient.sCard(
            CACHE_KEYS.chatUserSockets(targetUserId),
          );
          callback?.({ isOnline: count > 0 });
        } catch {
          callback?.({ isOnline: false });
        }
      },
    );

    // Hiệu ứng đang soạn tin nhắn (Typing Indicator)
    socket.on(
      "typing",
      async (payload: { conversationId?: string; isTyping?: boolean }) => {
        try {
          const { conversationId, isTyping } = payload || {};
          if (
            !conversationId ||
            !mongoose.Types.ObjectId.isValid(conversationId)
          ) {
            return;
          }

          const members = await getConversationMembers(conversationId);
          if (
            !members ||
            (members.buyerId !== currentUserId &&
              members.shopId !== currentUserId)
          ) {
            return;
          }

          const receiverId =
            members.buyerId === currentUserId
              ? members.shopId
              : members.buyerId;

          io.to(`user:${receiverId}`).emit("peer_typing", {
            conversationId,
            isTyping: Boolean(isTyping),
          });
        } catch {
          // Bỏ qua lỗi typing không quan trọng
        }
      },
    );

    socket.on("disconnect", async () => {
      socket.leave(`user:${currentUserId}`);
      await redisClient.sRem(socketSetKey, socket.id).catch(() => {});
    });
  });

  return io;
};
