import { Response } from "express";
import mongoose from "mongoose";
import SubOrder from "@/models/sub-order.model";
import { AccountRequest } from "@/interfaces/request.interfaces";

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
