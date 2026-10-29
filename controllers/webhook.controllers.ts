import { Request, Response } from "express";
import SubOrder from "@/models/sub-order.model";

import { triggerFullRevalidate } from "@/utils/revalidateFE.utils";
import { escrowSettlementQueue } from "@/queues/escrow.queue";

export const ghtkWebhook = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const webhookData = req.body;

    const { label_id, partner_id, status_id, reason } = webhookData;

    if (!label_id || !partner_id || status_id === undefined) {
      res
        .status(400)
        .json({ success: false, message: "Thiếu dữ liệu bắt buộc." });
      return;
    }

    let newStatus: string | null = null;
    const statusNumber = Number(status_id);

    if ([2, 3, 5].includes(statusNumber)) {
      newStatus = "SHIPPING";
    } else if ([4, 45].includes(statusNumber)) {
      newStatus = "DELIVERED";
    } else if ([7, 9, 20, 21].includes(statusNumber)) {
      newStatus = "RETURNED";
    }

    if (!newStatus) {
      res
        .status(200)
        .json({ success: true, message: "Đã nhận, không đổi trạng thái." });
      return;
    }

    const subOrder = await SubOrder.findById(partner_id);

    if (!subOrder) {
      res
        .status(200)
        .json({ success: true, message: "Đơn không tồn tại trên hệ thống." });
      return;
    }

    if (subOrder.status !== newStatus) {
      subOrder.status = newStatus as any;
      subOrder.statusHistory.push({
        status: newStatus,
        actionBy: "SYSTEM",
        reason: `[GHTK_WEBHOOK] ${reason || "Cập nhật tự động"}`,
        createdAt: new Date(),
      });

      await subOrder.save();

      if (newStatus === "DELIVERED") {
        await escrowSettlementQueue.add(
          `auto-settle-${subOrder._id}`,
          { subOrderId: subOrder._id },
          {
            delay: 3 * 24 * 60 * 60 * 1000,
            attempts: 3,
            backoff: { type: "exponential", delay: 5000 },
            removeOnComplete: true,
          },
        );
      }

      const redisKeysToClear = [
        `cache:orders:seller:${subOrder.sellerId}`,
        `cache:orders:buyer:${subOrder.buyerId}`,
      ];

      await triggerFullRevalidate("orders", redisKeysToClear, 2).catch((err) =>
        console.error("[Webhook Revalidate Failed]:", err),
      );
    }

    res.status(200).json({ success: true, message: "Cập nhật thành công." });
  } catch (error) {
    console.error("Lỗi Webhook GHTK:", error);
    res.status(200).json({ success: false, message: "Lỗi nội bộ." });
  }
};
