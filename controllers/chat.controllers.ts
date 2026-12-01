import { Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";

// model
import AccountUser from "@/models/account-user.model";
import Conversation from "@/models/conversation.model";
import Message from "@/models/message.model";

// interface & config
import { AccountRequest } from "@/interfaces/request.interfaces";
import { redisClient } from "@/config/redis.config";

// const & helper
import { CACHE_KEYS, CACHE_TTL } from "@/constants/cacheKeys";
import { generateUploadSignature } from "@/helpers/cloudinary.helper";

const createConversationSchema = z.object({
  shopId: z.string().refine((val) => mongoose.Types.ObjectId.isValid(val), {
    message: "shopId không hợp lệ",
  }),
});

const getMessagesQuerySchema = z.object({
  cursor: z
    .string()
    .refine((val) => mongoose.Types.ObjectId.isValid(val), {
      message: "cursor không hợp lệ",
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const getOrCreateConversationPost = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const buyerId = req.account!.id;

    const parsed = createConversationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "error",
        message: parsed.error.issues[0]?.message || "Dữ liệu không hợp lệ",
      });
      return;
    }

    const { shopId } = parsed.data;

    // Chặn tự chat với chính mình
    if (buyerId === shopId) {
      res.status(400).json({
        code: "error",
        message: "Bạn không thể tự nhắn tin với cửa hàng của chính mình.",
      });
      return;
    }

    // Kiểm tra Shop tồn tại, đang hoạt động và đã xác minh địa chỉ kho
    const shop = await AccountUser.findOne({
      _id: shopId,
      deleted: false,
      isActive: true,
      isVerifiedSeller: true,
    })
      .select("_id fullName avatar shopLocation.province isVerifiedSeller")
      .lean();

    if (!shop) {
      res.status(404).json({
        code: "error",
        message: "Cửa hàng không tồn tại hoặc chưa kích hoạt bán hàng.",
      });
      return;
    }

    // Atomic Find-or-Create
    const conversation = await Conversation.findOneAndUpdate(
      { buyerId, shopId },
      { $setOnInsert: { buyerId, shopId } },
      { new: true, upsert: true },
    )
      .populate("buyerId", "_id fullName avatar")
      .populate(
        "shopId",
        "_id fullName avatar shopLocation.province isVerifiedSeller",
      )
      .lean();

    // Cache cặp thành viên vào Redis để Socket check quyền O(1)
    if (conversation) {
      await redisClient.set(
        CACHE_KEYS.chatConvMembers(conversation._id.toString()),
        JSON.stringify({ buyerId, shopId }),
        { EX: CACHE_TTL.CHAT_CONV_MEMBERS },
      );
    }

    res.status(200).json({
      code: "success",
      message: "Lấy thông tin hội thoại thành công.",
      data: conversation,
    });
  } catch (error) {
    console.error("Lỗi hệ thống khi khởi tạo cuộc trò chuyện:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi khởi tạo cuộc trò chuyện.",
    });
  }
};

export const getMyConversationsGet = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account!.id;

    const conversations = await Conversation.find({
      $or: [{ buyerId: userId }, { shopId: userId }],
    })
      .sort({ lastMessageAt: -1 })
      .limit(50)
      .populate("buyerId", "_id fullName avatar")
      .populate(
        "shopId",
        "_id fullName avatar shopLocation.province isVerifiedSeller",
      )
      .lean();

    res.status(200).json({
      code: "success",
      data: conversations,
    });
  } catch (error) {
    console.error("Lỗi hệ thống khi tải danh sách tin nhắn:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi tải danh sách tin nhắn.",
    });
  }
};

export const getMessagesGet = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account!.id;
    const { conversationId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(`${conversationId}`)) {
      res.status(400).json({
        code: "error",
        message: "conversationId không hợp lệ.",
      });
      return;
    }

    const parsedQuery = getMessagesQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        code: "error",
        message: parsedQuery.error.issues[0]?.message || "Tham số không hợp lệ",
      });
      return;
    }

    const { cursor, limit } = parsedQuery.data;

    // Chống IDOR: Xác minh user hiện tại là thành viên của cuộc hội thoại
    const conversation = await Conversation.findById(conversationId)
      .select("buyerId shopId")
      .lean();

    if (!conversation) {
      res.status(404).json({
        code: "error",
        message: "Cuộc trò chuyện không tồn tại.",
      });
      return;
    }

    const isMember =
      conversation.buyerId.toString() === userId ||
      conversation.shopId.toString() === userId;

    if (!isMember) {
      res.status(403).json({
        code: "error",
        message: "Bạn không có quyền xem nội dung cuộc trò chuyện này.",
      });
      return;
    }

    // Truy vấn Cursor theo _id giảm dần
    const filter: Record<string, unknown> = { conversationId };
    if (cursor) {
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    // Lấy dư 1 bản ghi (limit + 1) để biết chính xác còn trang cũ hơn hay không
    const rawMessages = await Message.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = rawMessages.length > limit;
    const slicedMessages = hasMore ? rawMessages.slice(0, limit) : rawMessages;

    // Đảo ngược mảng để FE render từ trên xuống dưới (cũ -> mới)
    const messages = slicedMessages.reverse();
    const nextCursor =
      hasMore && messages.length > 0 ? messages[0]._id.toString() : null;

    res.status(200).json({
      code: "success",
      data: {
        messages,
        nextCursor,
        hasMore,
      },
    });
  } catch (error) {
    console.error("Lỗi hệ thống khi tải lịch sử tin nhắn:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi tải lịch sử tin nhắn.",
    });
  }
};

export const getUnreadCountGet = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account!.id;
    const cacheKey = CACHE_KEYS.chatUnreadTotal(userId);

    const cachedTotal = await redisClient.get(cacheKey);
    if (cachedTotal !== null) {
      res.status(200).json({
        code: "success",
        data: { unreadTotal: Math.max(0, Number(cachedTotal)) },
      });
      return;
    }

    // Cache miss -> Tính tổng từ MongoDB và nạp lại vào Redis (Self-healing)
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const aggResult = await Conversation.aggregate([
      {
        $match: {
          $or: [{ buyerId: userObjectId }, { shopId: userObjectId }],
        },
      },
      {
        $project: {
          unread: {
            $cond: [
              { $eq: ["$buyerId", userObjectId] },
              "$unreadCountBuyer",
              "$unreadCountShop",
            ],
          },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: "$unread" },
        },
      },
    ]);

    const unreadTotal = aggResult[0]?.total || 0;
    await redisClient.set(cacheKey, String(unreadTotal), { EX: 3600 });

    res.status(200).json({
      code: "success",
      data: { unreadTotal },
    });
  } catch (error) {
    console.error("[getUnreadCountGet Error]:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi lấy số tin nhắn chưa đọc.",
    });
  }
};

export const getChatUploadSignatureGet = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account!.id;
    const { conversationId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(`${conversationId}`)) {
      res.status(400).json({
        code: "error",
        message: "conversationId không hợp lệ.",
      });
      return;
    }

    // Throttle chống spam xin chữ ký (tối đa 1 lần / 2 giây)
    const throttleKey = CACHE_KEYS.chatUploadThrottle(userId);
    const isAllowed = await redisClient.set(throttleKey, "1", {
      NX: true,
      EX: 2,
    });
    if (!isAllowed) {
      res.status(429).json({
        code: "error",
        message: "Thao tác quá nhanh, vui lòng thử lại sau giây lát.",
      });
      return;
    }

    // Chống IDOR: Chỉ thành viên của phòng chat mới được cấp quyền upload vào folder này
    const conversation = await Conversation.findById(conversationId)
      .select("buyerId shopId")
      .lean();

    if (!conversation) {
      res.status(404).json({
        code: "error",
        message: "Cuộc trò chuyện không tồn tại.",
      });
      return;
    }

    const isMember =
      conversation.buyerId.toString() === userId ||
      conversation.shopId.toString() === userId;

    if (!isMember) {
      res.status(403).json({
        code: "error",
        message: "Bạn không có quyền tải ảnh lên cuộc trò chuyện này.",
      });
      return;
    }

    const folder = `CHAT/conv_${conversationId}`;
    const signatureData = generateUploadSignature(folder, ["chat_media"]);

    res.status(200).json({
      code: "success",
      data: signatureData,
    });
  } catch (error) {
    console.error("[getChatUploadSignatureGet Error]:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi tạo chữ ký tải ảnh.",
    });
  }
};
