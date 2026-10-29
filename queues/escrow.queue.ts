import { Queue, Worker, Job } from "bullmq";
import mongoose from "mongoose";
import SubOrder from "@/models/sub-order.model";
import { triggerFullRevalidate } from "@/utils/revalidateFE.utils";
// Nhớ import connection Redis của BullMQ (thường dùng ioredis)
import IORedis from "ioredis";

const redisConnection = new IORedis(process.env.REDIS_URL as string, {
  maxRetriesPerRequest: null,
});

// 1. Khởi tạo Queue
export const escrowSettlementQueue = new Queue("escrow-settlement", {
  connection: redisConnection,
});

// 2. Định nghĩa Worker (Người công nhân sẽ chạy sau 3 ngày)
export const escrowWorker = new Worker(
  "escrow-settlement",
  async (job: Job) => {
    const { subOrderId } = job.data;
    console.log(
      `[Escrow Worker] Đang kiểm tra đơn hàng tự động: ${subOrderId}`,
    );

    const session = await mongoose.startSession();
    try {
      session.startTransaction();

      // Chỉ lấy đơn hàng nếu nó VẪN CÒN đang ở trạng thái DELIVERED
      const subOrder = await SubOrder.findOne({
        _id: subOrderId,
        status: "DELIVERED", // Chốt chặn an toàn: Lỡ Buyer đã Hủy hoặc Đã Nhận thì truy vấn này trả về null
      }).session(session);

      if (!subOrder) {
        // Đơn không còn ở trạng thái DELIVERED (Buyer đã chủ động tác động) -> Bỏ qua
        await session.abortTransaction();
        return;
      }

      // 3. Tiến hành chốt đơn tự động
      subOrder.status = "COMPLETED";
      subOrder.financials.settlementStatus = "SETTLED";
      subOrder.statusHistory.push({
        status: "COMPLETED",
        actionBy: "SYSTEM",
        reason: "Tự động hoàn thành sau 3 ngày kể từ khi giao hàng thành công",
        createdAt: new Date(),
      });

      await subOrder.save({ session });
      await session.commitTransaction();

      // 4. Xóa cache và báo FE revalidate
      const redisKeysToClear = [
        `cache:orders:seller:${subOrder.sellerId}`,
        `cache:orders:buyer:${subOrder.buyerId}`,
      ];
      triggerFullRevalidate("orders", redisKeysToClear, 2).catch(console.error);

      console.log(`[Escrow Worker] Đã chốt thành công đơn hàng: ${subOrderId}`);
    } catch (error) {
      await session.abortTransaction();
      console.error(
        `[Escrow Worker Error] Lỗi khi chốt đơn ${subOrderId}:`,
        error,
      );
      throw error; // Ném lỗi ra để BullMQ retry theo cấu hình
    } finally {
      session.endSession();
    }
  },
  {
    connection: redisConnection,
    concurrency: 5, // Xử lý đồng thời 5 đơn cùng lúc
  },
);
