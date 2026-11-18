import { Response, NextFunction } from "express";
import { AccountRequest } from "@/interfaces/request.interfaces";
import AccountUser from "@/models/account-user.model";
import { CACHE_KEYS } from "@/constants/cacheKeys";
import { redisClient } from "@/config/redis.config";

export const requireShopLocation = async (
  req: AccountRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const cachedProfile = await redisClient
      .get(CACHE_KEYS.userProfile(userId))
      .catch(() => null);

    if (cachedProfile) {
      const parsedUser = JSON.parse(cachedProfile) as {
        shopLocation?: { province?: string } | null;
      };
      if (parsedUser?.shopLocation?.province) {
        next();
        return;
      }
    }

    const user = await AccountUser.findById(userId)
      .select("shopLocation isVerifiedSeller")
      .lean();

    if (!user || !user.shopLocation || !user.shopLocation.province) {
      res.status(403).json({
        code: "SHOP_LOCATION_REQUIRED",
        message:
          "Bạn cần khai báo địa chỉ kho lấy hàng để bắt đầu kinh doanh trên nền tảng.",
      });
      return;
    }

    next();
  } catch (error) {
    console.error("[Require Shop Location Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};
