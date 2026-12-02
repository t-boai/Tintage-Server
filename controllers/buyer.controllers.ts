import { Response } from "express";
import mongoose from "mongoose";

// mode;s
import SubOrder from "@/models/sub-order.model";
import AccountUser from "@/models/account-user.model";
import Product from "@/models/products.models";

// interfaces & utils
import { AccountRequest } from "@/interfaces/request.interfaces";
import { triggerFullRevalidate } from "@/utils/revalidateFE.utils";

// controller & config
import { invalidateShopCache } from "@/controllers/shop.controllers";
import { redisClient, SAFE_UNLOCK_LUA } from "@/config/redis.config";
import { randomUUID } from "node:crypto";
import { escrowSettlementQueue } from "@/queues/escrow.queue";

export const getBuyerOrders = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const buyerId = req.account?.id;
    if (!buyerId) {
      res.status(401).json({ code: "error", message: "Từ chối truy cập." });
      return;
    }

    const { tab = "all", page = "1", limit = "10", search = "" } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit as string, 10) || 10);
    const skip = (pageNum - 1) * limitNum;

    const matchFilter: any = {
      buyerId: new mongoose.Types.ObjectId(buyerId),
    };

    if (search) {
      matchFilter.orderCode = { $regex: new RegExp(search as string, "i") };
    }

    const TAB_TO_STATUS: Record<string, string[]> = {
      all: [
        "PENDING",
        "PREPARING",
        "SHIPPING",
        "DELIVERED",
        "COMPLETED",
        "CANCELLED",
        "RETURNED",
      ],
      pending: ["PENDING"],
      preparing: ["PREPARING"],
      shipping: ["SHIPPING"],
      delivered: ["DELIVERED"],
      completed: ["COMPLETED"],
      cancelled: ["CANCELLED", "RETURNED"],
    };

    const targetStatuses = TAB_TO_STATUS[tab as string] || TAB_TO_STATUS.all;
    if (tab !== "all") {
      matchFilter.status = { $in: targetStatuses };
    }

    // aggregation pipeline
    const pipeline: mongoose.PipelineStage[] = [
      { $match: matchFilter },
      {
        $facet: {
          // Tính tổng số lượng  để phân trang
          metadata: [{ $count: "total" }],

          // Tính Counters cho các Tabs (Chỉ quét các đơn chưa hoàn thành/hủy)
          counters: [
            {
              $match: {
                buyerId: new mongoose.Types.ObjectId(buyerId),
                status: {
                  $in: ["PENDING", "PREPARING", "SHIPPING", "DELIVERED"],
                },
              },
            },
            {
              $group: {
                _id: "$status",
                count: { $sum: 1 },
              },
            },
          ],

          // Lấy data
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limitNum },

            {
              $lookup: {
                from: "users",
                localField: "sellerId",
                foreignField: "_id",
                as: "sellerInfo",
              },
            },
            {
              $unwind: {
                path: "$sellerInfo",
                preserveNullAndEmptyArrays: true,
              },
            },

            // lấy phương thức thanh toán
            {
              $lookup: {
                from: "orders",
                localField: "orderId",
                foreignField: "_id",
                as: "orderInfo",
              },
            },
            {
              $unwind: { path: "$orderInfo", preserveNullAndEmptyArrays: true },
            },
            {
              $project: {
                orderCode: 1,
                items: 1,
                financials: 1,
                status: 1,
                shippingMethod: 1,
                shippingDetails: 1,
                createdAt: 1,
                cancelReason: 1,
                seller: {
                  id: "$sellerInfo._id",
                  fullName: "$sellerInfo.fullName",
                  avatar: "$sellerInfo.avatar",
                },
                paymentMethod: "$orderInfo.paymentMethod",
              },
            },
          ],
        },
      },
    ];

    const [result] = await SubOrder.aggregate(pipeline);

    const rawCounters = result.counters || [];
    const formattedCounters = {
      pending: rawCounters.find((c: any) => c._id === "PENDING")?.count || 0,
      preparing:
        rawCounters.find((c: any) => c._id === "PREPARING")?.count || 0,
      shipping: rawCounters.find((c: any) => c._id === "SHIPPING")?.count || 0,
      delivered:
        rawCounters.find((c: any) => c._id === "DELIVERED")?.count || 0,
    };

    const totalRecords = result.metadata[0]?.total || 0;

    res.status(200).json({
      code: "success",
      message: "Lấy danh sách đơn mua thành công.",
      data: {
        records: result.data,
        pagination: {
          page: pageNum,
          limit: limitNum,
          totalRecords,
          totalPages: Math.ceil(totalRecords / limitNum),
        },
        counters: formattedCounters,
      },
    });
  } catch (error) {
    console.error("Lỗi khi lấy thông tin đơn mua:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const cancelBuyerOrder = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  const session = await mongoose.startSession();
  const lockIdentifier = randomUUID();
  const { id: subOrderId } = req.params;
  const lockKey = `lock:suborder:${subOrderId}`;

  try {
    const buyerId = req.account?.id;
    const { cancelReason } = req.body;

    if (!buyerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    if (!cancelReason || cancelReason.trim().length < 3) {
      res
        .status(400)
        .json({ code: "error", message: "Vui lòng nhập lý do hủy đơn." });
      return;
    }

    // Chặn spam click
    const isLocked = await redisClient.set(lockKey, lockIdentifier, {
      NX: true,
      EX: 10,
    });
    if (!isLocked) {
      res.status(429).json({
        code: "error",
        message: "Hệ thống đang xử lý, vui lòng thử lại sau.",
      });
      return;
    }

    session.startTransaction();

    const subOrder = await SubOrder.findOne({
      _id: subOrderId,
      buyerId: buyerId,
    }).session(session);

    if (!subOrder) {
      throw new Error("Không tìm thấy đơn hàng.");
    }

    if (subOrder.status !== "PENDING") {
      throw new Error(
        "Không thể hủy: Đơn hàng đã được người bán xác nhận hoặc đang xử lý.",
      );
    }

    // Hoàn trả stock
    if (subOrder.items && subOrder.items.length > 0) {
      const bulkOps = subOrder.items.map((item) => ({
        updateOne: {
          filter: { _id: item.productId },
          update: {
            $inc: { stock: item.quantity, salesCount: -item.quantity },
          },
        },
      }));
      await Product.bulkWrite(bulkOps, { session });
    }

    // Cập nhật trạng thái
    subOrder.status = "CANCELLED";
    subOrder.cancelReason = cancelReason.trim();
    subOrder.statusHistory.push({
      status: "CANCELLED",
      actionBy: "BUYER",
      reason: cancelReason.trim(),
      createdAt: new Date(),
    });

    await subOrder.save({ session });
    await session.commitTransaction();

    const sellerUser = await AccountUser.findById(subOrder.sellerId)
      .select("slug")
      .lean();
    invalidateShopCache(subOrder.sellerId.toString(), sellerUser?.slug).catch(
      console.error,
    );

    const jobId = `auto-settle-${subOrderId}`;
    escrowSettlementQueue
      .getJob(jobId)
      .then((job) => {
        if (job) job.remove();
      })
      .catch((err) => console.error("Lỗi xóa job escrow:", err));

    const redisKeysToClear = [
      `cache:orders:seller:${subOrder.sellerId}`,
      `cache:orders:buyer:${buyerId}`,
    ];
    triggerFullRevalidate("orders", redisKeysToClear, 2).catch(console.error);

    res
      .status(200)
      .json({ code: "success", message: "Đã hủy đơn hàng thành công." });
  } catch (error: any) {
    await session.abortTransaction();
    console.error("[Cancel Buyer Order Error]:", error);

    const isClientError =
      error.message.includes("Không thể hủy") ||
      error.message.includes("Không tìm thấy");
    res.status(isClientError ? 400 : 500).json({
      code: "error",
      message: isClientError ? error.message : "Lỗi hệ thống Server.",
    });
  } finally {
    session.endSession();
    await redisClient
      .eval(SAFE_UNLOCK_LUA, { keys: [lockKey], arguments: [lockIdentifier] })
      .catch(console.error);
  }
};

export const confirmOrderReceived = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  const session = await mongoose.startSession();
  const lockIdentifier = randomUUID();
  const { id: subOrderId } = req.params;
  const lockKey = `lock:suborder:${subOrderId}`;

  try {
    const buyerId = req.account?.id;

    if (!buyerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    const isLocked = await redisClient.set(lockKey, lockIdentifier, {
      NX: true,
      EX: 10,
    });
    if (!isLocked) {
      res.status(429).json({
        code: "error",
        message: "Hệ thống đang xử lý, vui lòng thử lại sau.",
      });
      return;
    }

    session.startTransaction();

    // Chỉ cho phép xác nhận khi đơn đang SHIPPING hoặc DELIVERED
    const subOrder = await SubOrder.findOne({
      _id: subOrderId,
      buyerId: buyerId,
      status: { $in: ["SHIPPING", "DELIVERED"] },
    }).session(session);

    if (!subOrder) {
      throw new Error(
        "Đơn hàng không tồn tại hoặc chưa đến giai đoạn giao hàng.",
      );
    }

    // Đổi trạng thái hoàn thành
    subOrder.status = "COMPLETED";
    subOrder.financials.settlementStatus = "SETTLED";
    subOrder.statusHistory.push({
      status: "COMPLETED",
      actionBy: "BUYER",
      reason: "Người mua đã nhận được hàng và xác nhận thành công",
      createdAt: new Date(),
    });

    await subOrder.save({ session });
    await session.commitTransaction();

    const redisKeysToClear = [
      `cache:orders:seller:${subOrder.sellerId}`,
      `cache:orders:buyer:${buyerId}`,
    ];
    triggerFullRevalidate("orders", redisKeysToClear, 2).catch(console.error);

    res.status(200).json({
      code: "success",
      message: "Đơn hàng đã hoàn thành thành công!",
    });
  } catch (error: any) {
    await session.abortTransaction();
    console.error("[Confirm Received Error]:", error);

    const isClientError = error.message.includes("chưa đến giai đoạn");
    res.status(isClientError ? 400 : 500).json({
      code: "error",
      message: isClientError ? error.message : "Lỗi hệ thống Server.",
    });
  } finally {
    session.endSession();
    await redisClient
      .eval(SAFE_UNLOCK_LUA, { keys: [lockKey], arguments: [lockIdentifier] })
      .catch(console.error);
  }
};

export const getBuyerOrderDetails = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const buyerId = req.account?.id;
    const { id: subOrderId } = req.params;

    if (!buyerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res
        .status(400)
        .json({ code: "error", message: "Mã đơn hàng không hợp lệ." });
      return;
    }

    const pipeline: mongoose.PipelineStage[] = [
      {
        $match: {
          _id: new mongoose.Types.ObjectId(`${subOrderId}`),
          buyerId: new mongoose.Types.ObjectId(buyerId),
        },
      },
      // Lookup bảng 'users' lấy thông tin Shop
      {
        $lookup: {
          from: "users",
          localField: "sellerId",
          foreignField: "_id",
          as: "sellerInfo",
        },
      },
      { $unwind: { path: "$sellerInfo", preserveNullAndEmptyArrays: true } },

      // Lookup bảng 'orders' lấy phương thức thanh toán
      {
        $lookup: {
          from: "orders",
          localField: "orderId",
          foreignField: "_id",
          as: "orderInfo",
        },
      },
      { $unwind: { path: "$orderInfo", preserveNullAndEmptyArrays: true } },

      {
        $project: {
          orderCode: 1,
          items: 1,
          financials: 1,
          status: 1,
          shippingMethod: 1,
          shippingDetails: 1,
          shippingAddress: 1,
          note: 1,
          statusHistory: 1,
          cancelReason: 1,
          createdAt: 1,
          updatedAt: 1,
          seller: {
            id: "$sellerInfo._id",
            fullName: "$sellerInfo.fullName",
            avatar: "$sellerInfo.avatar",
            phone: "$sellerInfo.phone",
          },
          paymentMethod: "$orderInfo.paymentMethod",
        },
      },
    ];

    const [subOrder] = await SubOrder.aggregate(pipeline);

    if (!subOrder) {
      res
        .status(404)
        .json({ code: "error", message: "Không tìm thấy đơn hàng." });
      return;
    }

    res.status(200).json({
      code: "success",
      message: "Lấy chi tiết đơn hàng thành công.",
      data: subOrder,
    });
  } catch (error) {
    console.error("Lỗi khi lấy chi tiết đơn hàng của người mua:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};
