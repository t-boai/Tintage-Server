import { Response } from "express";
import { z } from "zod";
import mongoose from "mongoose";

// interface & config
import { AccountRequest } from "@/interfaces/request.interfaces";
import { redisClient } from "@/config/redis.config";
import { HOME_CACHE_KEYS } from "@/config/homeCacheKey.config";

// queue & utils
import { triggerFullRevalidate } from "@/utils/revalidateFE.utils";
import { fileCleanupQueue } from "@/queues/fileCleanup.queue";
import { invalidateShopCache } from "@/controllers/shop.controllers";

// helper & const
import { generateUploadSignature } from "@/helpers/cloudinary.helper";
import { createGHTKOrder } from "@/helpers/createGHTKOrder.helper";

// model
import Product from "@/models/products.models";
import Categories from "@/models/categories.models";
import SubOrder from "@/models/sub-order.model";
import AccountUser from "@/models/account-user.model";

const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const getSellerProducts = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const { tab = "all", page = "1", limit = "10", search = "" } = req.query;
    const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNumber = Math.min(
      50,
      Math.max(1, parseInt(limit as string, 10) || 10),
    );
    const skip = (pageNumber - 1) * limitNumber;

    const baseFilter: Record<string, any> = {
      seller: new mongoose.Types.ObjectId(userId),
      deleted: false,
    };

    if (typeof search === "string" && search.trim() !== "") {
      const keyword = escapeRegex(search.trim());
      baseFilter.$or = [
        { name: { $regex: keyword, $options: "i" } },
        { brand: { $regex: keyword, $options: "i" } },
      ];
    }

    let tabFilter: Record<string, any> = {};
    if (tab === "active") {
      tabFilter = { isActive: true, stock: { $gt: 0 } };
    } else if (tab === "out_of_stock") {
      tabFilter = { isActive: true, stock: { $lte: 0 } };
    } else if (tab === "hidden") {
      tabFilter = { isActive: false };
    }

    const finalQuery = { ...baseFilter, ...tabFilter };

    const [products, tabCounts] = await Promise.all([
      Product.find(finalQuery)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .select("-description")
        .lean(),

      Product.aggregate([
        { $match: baseFilter },
        {
          $facet: {
            all: [{ $count: "count" }],
            active: [
              { $match: { isActive: true, stock: { $gt: 0 } } },
              { $count: "count" },
            ],
            out_of_stock: [
              { $match: { isActive: true, stock: { $lte: 0 } } },
              { $count: "count" },
            ],
            hidden: [{ $match: { isActive: false } }, { $count: "count" }],
          },
        },
      ]),
    ]);

    const formatCount = (facetResult: any[]) => facetResult?.[0]?.count || 0;
    const counters = {
      all: formatCount(tabCounts[0]?.all),
      active: formatCount(tabCounts[0]?.active),
      out_of_stock: formatCount(tabCounts[0]?.out_of_stock),
      hidden: formatCount(tabCounts[0]?.hidden),
    };

    const currentTabCount =
      counters[tab as keyof typeof counters] ?? counters.all;
    const totalPages = Math.max(1, Math.ceil(currentTabCount / limitNumber));

    res.status(200).json({
      code: "success",
      message: "Lấy danh sách thành công",
      data: {
        items: products,
        counters,
        pagination: {
          page: pageNumber,
          limit: limitNumber,
          totalItems: currentTabCount,
          totalPages,
        },
      },
    });
  } catch (error) {
    console.error("[Get Seller Products Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

const updateProductSchema = z.object({
  name: z.string().trim().min(1).optional(),
  price: z.number().min(0).optional(),
  originalPrice: z.number().min(0).optional(),
  stock: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  images: z
    .array(
      z.object({
        url: z.string().url(),
        publicId: z.string().min(1),
      }),
    )
    .min(1)
    .max(9)
    .optional(),
});

export const updateSellerProduct = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    const { id: productId } = req.params;

    if (!userId || !mongoose.Types.ObjectId.isValid(`${productId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    const parseResult = updateProductSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        code: "error",
        message:
          parseResult.error.issues[0]?.message || "Dữ liệu không hợp lệ.",
      });
      return;
    }
    const updateData = parseResult.data;

    const oldProduct = await Product.findOne({
      _id: productId,
      seller: userId,
      deleted: false,
    })
      .select("images price name isActive stock isFeatured slug")
      .lean();

    if (!oldProduct) {
      res.status(404).json({
        code: "error",
        message: "Sản phẩm không tồn tại hoặc không có quyền thao tác.",
      });
      return;
    }

    await Product.updateOne(
      { _id: productId },
      { $set: updateData },
      { runValidators: true },
    );

    res.status(200).json({
      code: "success",
      message: "Cập nhật sản phẩm thành công",
    });

    //  thuật toán delta comparison
    const oldImages = oldProduct.images || [];
    if (updateData.images) {
      const newPublicIds = new Set(
        updateData.images.map((img) => img.publicId),
      );

      const deletedPublicIds = oldImages
        .filter((oldImg: any) => !newPublicIds.has(oldImg.publicId))
        .map((img: any) => img.publicId);

      if (deletedPublicIds.length > 0) {
        const cleanupJobs = deletedPublicIds.map((publicId) => ({
          name: `delete-cloudinary-image-${productId}`,
          data: { publicId },
          opts: {
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: true,
          },
        }));

        fileCleanupQueue.addBulk(cleanupJobs).catch(console.error);
      }
    }
    if (oldProduct.slug) {
      triggerFullRevalidate(`product-${oldProduct.slug}`).catch(console.error);
    }

    const isPriceChanged =
      updateData.price !== undefined && oldProduct.price !== updateData.price;
    const isNameChanged =
      updateData.name !== undefined && oldProduct.name !== updateData.name;

    const oldCoverUrl = oldImages[0]?.url;
    const newCoverUrl = updateData.images?.[0]?.url;
    const isCoverImageChanged =
      newCoverUrl !== undefined && oldCoverUrl !== newCoverUrl;

    const oldStock = oldProduct.stock ?? 0;
    const newStock =
      updateData.stock !== undefined ? updateData.stock : oldStock;
    const isStockDrained = oldStock > 0 && newStock <= 0;
    const isRestocked = oldStock <= 0 && newStock > 0;

    const oldActive = oldProduct.isActive ?? false;
    const newActive =
      updateData.isActive !== undefined ? updateData.isActive : oldActive;
    const isDeactivated = oldActive === true && newActive === false;
    const isReactivated = oldActive === false && newActive === true;

    const shouldPurgeHomeCache =
      isPriceChanged ||
      isNameChanged ||
      isCoverImageChanged ||
      isStockDrained ||
      isRestocked ||
      isDeactivated ||
      isReactivated;

    if (shouldPurgeHomeCache) {
      triggerFullRevalidate(
        "home-products",
        [HOME_CACHE_KEYS.FEATURED, HOME_CACHE_KEYS.DAILY_DISCOVER],
        2,
      ).catch(console.error);

      const sellerUser = await AccountUser.findById(userId)
        .select("slug")
        .lean();
      invalidateShopCache(userId, sellerUser?.slug).catch(console.error);
    }
  } catch (error) {
    console.error("[Update Seller Product Error]:", error);
    if (!res.headersSent) {
      res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
    }
  }
};

export const getProductUploadSignature = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const throttleKey = `throttle:product_upload_sig:${userId}`;
    const requests = await redisClient.incr(throttleKey);

    if (requests === 1) {
      await redisClient.expire(throttleKey, 60);
    }

    if (requests > 10) {
      res.status(429).json({
        code: "error",
        message: "Thao tác quá nhanh. Vui lòng đợi 1 phút để tiếp tục upload.",
      });
      return;
    }

    const folderName = `Products/user_${userId}`;

    const tags = ["temporary_upload", `user_${userId}`];

    const uploadData = generateUploadSignature(folderName, tags);

    res.status(200).json({
      code: "success",
      message: "Tạo signature thành công.",
      data: uploadData,
    });
  } catch (error) {
    console.error("[Get Product Upload Signature Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

const baseProductSchema = z.object({
  name: z.string().trim().min(1, "Vui lòng nhập tên sản phẩm").max(200),
  category: z.string().regex(/^[0-9a-fA-F]{24}$/, "Danh mục không hợp lệ"),
  images: z
    .array(
      z.object({
        url: z.string().url(),
        publicId: z.string().min(1),
      }),
    )
    .min(1, "Sản phẩm phải có ít nhất 1 hình ảnh")
    .max(9, "Tối đa 9 hình ảnh"),
  isActive: z.boolean().default(false),
});

const draftProductSchema = baseProductSchema.extend({
  brand: z.string().trim().optional().default("No Brand"),
  price: z.number().min(0).optional().default(0),
  originalPrice: z.number().min(0).optional().default(0),
  stock: z.number().int().min(0).optional().default(0),
  condition: z.number().min(0).max(100).optional().default(100),
  gender: z
    .enum(["men", "women", "unisex", "kids"])
    .optional()
    .default("unisex"),
  size: z.string().trim().optional().default(""),
  colors: z.array(z.string().trim()).optional().default([]),
  material: z.string().trim().optional().default(""),
  description: z.string().trim().optional().default(""),
});

const publishProductSchema = baseProductSchema.extend({
  brand: z.string().trim().min(1, "Vui lòng nhập thương hiệu"),
  price: z.number().min(1000, "Giá bán tối thiểu 1.000đ"),
  originalPrice: z.number().min(0).optional().default(0),
  stock: z.number().int().min(1, "Tồn kho phải lớn hơn 0 để đăng bán"),
  condition: z.number().min(0).max(100).default(100),
  gender: z.enum(["men", "women", "unisex", "kids"]).default("unisex"),
  size: z.string().trim().min(1, "Vui lòng chọn size").default("FreeSize"),
  colors: z.array(z.string().trim()).min(1, "Vui lòng chọn ít nhất 1 màu"),
  material: z.string().trim().optional().default(""),
  description: z.string().trim().min(10, "Mô tả sản phẩm quá ngắn"),
});

export const createSellerProduct = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  const rollbackUploadedImages = (imagesPayload?: any[]) => {
    if (imagesPayload && Array.isArray(imagesPayload)) {
      const publicIds = imagesPayload
        .map((img: any) => img.publicId)
        .filter(Boolean);
      if (publicIds.length > 0) {
        const cleanupJobs = publicIds.map((publicId: string) => ({
          name: `rollback-cloudinary-image`,
          data: { publicId },
          opts: {
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: true,
          },
        }));
        fileCleanupQueue.addBulk(cleanupJobs).catch(console.error);
      }
    }
  };

  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const lockKey = `lock:create_product:${userId}`;
    const isLocked = await redisClient.set(lockKey, "LOCKED", {
      NX: true,
      EX: 3,
    });

    if (!isLocked) {
      res.status(429).json({
        code: "error",
        message: "Hệ thống đang xử lý, vui lòng không click nhiều lần.",
      });
      return;
    }

    const isPublishing = req.body.isActive === true;
    const schemaToUse = isPublishing
      ? publishProductSchema
      : draftProductSchema;

    const parseResult = schemaToUse.safeParse(req.body);
    if (!parseResult.success) {
      rollbackUploadedImages(req.body.images);

      res.status(400).json({
        code: "error",
        message:
          parseResult.error.issues[0]?.message || "Dữ liệu không hợp lệ.",
      });
      return;
    }

    const validatedData = parseResult.data;

    const [categoryExists, sellerUser] = await Promise.all([
      Categories.exists({
        _id: validatedData.category,
        deleted: false,
      }),
      AccountUser.findById(userId).select("slug shopLocation.province").lean(),
    ]);

    if (!categoryExists) {
      rollbackUploadedImages(req.body.images);

      res.status(400).json({
        code: "error",
        message: "Danh mục không tồn tại hoặc đã bị xóa.",
      });
      return;
    }

    if (isPublishing && !sellerUser?.shopLocation?.province) {
      rollbackUploadedImages(req.body.images);

      res.status(400).json({
        code: "MISSING_SHOP_LOCATION",
        message:
          "Vui lòng cập nhật địa chỉ kho lấy hàng trước khi đăng bán sản phẩm.",
      });
      return;
    }

    const newProduct = await Product.create({
      ...validatedData,
      seller: userId,
      location: sellerUser?.shopLocation?.province || "",
    });

    res.status(201).json({
      code: "success",
      message: isPublishing
        ? "Đăng bán sản phẩm thành công!"
        : "Đã lưu nháp sản phẩm.",
      data: {
        _id: newProduct._id,
        slug: newProduct.slug,
      },
    });

    if (isPublishing) {
      invalidateShopCache(userId, sellerUser?.slug).catch(console.error);
    }
  } catch (error: any) {
    console.error("[Create Seller Product Error]:", error);

    rollbackUploadedImages(req.body.images);

    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors).map(
        (err: any) => err.message,
      );

      if (!res.headersSent) {
        res.status(400).json({
          code: "error",
          message: messages.join(", "),
        });
      }
      return;
    }

    if (!res.headersSent) {
      res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
    }
  }
};

export const deleteSellerProduct = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    const { id: productId } = req.params;

    if (!userId || !mongoose.Types.ObjectId.isValid(`${productId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    const product = await Product.findOne({
      _id: productId,
      seller: userId,
      deleted: false,
    }).lean();

    if (!product) {
      res.status(404).json({
        code: "error",
        message: "Sản phẩm không tồn tại hoặc bạn không có quyền xóa.",
      });
      return;
    }

    await Product.updateOne(
      { _id: productId },
      {
        $set: {
          deleted: true,
          isActive: false,
          stock: 0,
        },
      },
    );

    res.status(200).json({
      code: "success",
      message: "Đã xóa sản phẩm thành công.",
    });

    if (product.slug) {
      triggerFullRevalidate(`product-${product.slug}`).catch(console.error);
    }

    if (product.isActive && product.stock > 0) {
      triggerFullRevalidate(
        "home-products",
        [HOME_CACHE_KEYS.FEATURED, HOME_CACHE_KEYS.DAILY_DISCOVER],
        2,
      ).catch(console.error);

      const sellerUser = await AccountUser.findById(userId)
        .select("slug")
        .lean();
      invalidateShopCache(userId, sellerUser?.slug).catch(console.error);
    }
  } catch (error: any) {
    console.error("Delete Seller Product Error:", error);
    if (!res.headersSent) {
      res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
    }
  }
};

export const getSellerOrders = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const sellerId = req.account?.id;
    if (!sellerId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const { tab = "all", page = "1", limit = "10", search = "" } = req.query;
    const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNumber = Math.min(
      50,
      Math.max(1, parseInt(limit as string, 10) || 10),
    );

    let skip = (pageNumber - 1) * limitNumber;
    if (skip > 10000) {
      res.status(400).json({
        code: "error",
        message: "Phạm vi trang quá lớn. Vui lòng dùng bộ lọc ngày tháng.",
      });
      return;
    }

    const matchFilter: Record<string, any> = {
      sellerId: new mongoose.Types.ObjectId(sellerId),
    };

    if (tab !== "all") {
      matchFilter.status = (tab as string).toUpperCase();
    }

    if (typeof search === "string" && search.trim() !== "") {
      matchFilter.orderCode = search.trim().toUpperCase();
    }

    const activeStatuses = [
      "PENDING",
      "PREPARING",
      "SHIPPING",
      "RETURNED",
      "CANCELLED",
    ];

    const [orders, statusCounts, totalCurrentTab] = await Promise.all([
      SubOrder.find(matchFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      SubOrder.aggregate([
        {
          $match: {
            sellerId: new mongoose.Types.ObjectId(sellerId),
            status: { $in: activeStatuses },
          },
        },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
          },
        },
      ]),

      SubOrder.countDocuments(matchFilter),
    ]);

    const counters = {
      pending: 0,
      preparing: 0,
      shipping: 0,
      cancelled: 0,
      returned: 0,
    };

    statusCounts.forEach((st) => {
      const statusKey = st._id.toLowerCase() as keyof typeof counters;
      if (counters[statusKey] !== undefined) {
        counters[statusKey] = st.count;
      }
    });

    const totalPages = Math.max(1, Math.ceil(totalCurrentTab / limitNumber));

    res.status(200).json({
      code: "success",
      message: "Lấy danh sách đơn hàng thành công",
      data: {
        items: orders,
        counters,
        pagination: {
          page: pageNumber,
          limit: limitNumber,
          totalItems: totalCurrentTab,
          totalPages,
        },
      },
    });
  } catch (error) {
    console.error("[Get Seller Orders Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const confirmSellerOrder = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  const session = await mongoose.startSession();

  try {
    const sellerId = req.account?.id;
    const { id: subOrderId } = req.params;

    if (!sellerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    const lockKey = `lock:suborder:${subOrderId}`;
    const isLocked = await redisClient.set(lockKey, "LOCKED", {
      NX: true,
      EX: 10,
    });

    if (!isLocked) {
      res.status(429).json({
        code: "error",
        message: "Hệ thống đang xử lý đơn này, vui lòng thử lại sau.",
      });
      return;
    }

    try {
      // lấy thông tin kho của user
      const seller = await AccountUser.findById(sellerId)
        .select("address phone fullName")
        .lean();

      if (!seller || !seller.address || seller.address.length === 0) {
        res.status(400).json({
          code: "error",
          message:
            "Vui lòng cập nhật Địa chỉ kho hàng trong Hồ sơ trước khi xác nhận đơn.",
        });
        return;
      }

      const addresses = seller.address as any[];
      const pickupAddress =
        addresses.find((addr) => addr.isDefault) || addresses[0];

      session.startTransaction();

      // check đơn hàng
      const subOrder = await SubOrder.findOne({
        _id: subOrderId,
        sellerId: sellerId,
        status: "PENDING",
      }).session(session);

      if (!subOrder) {
        throw new Error(
          "Không thể xác nhận: Đơn hàng không tồn tại hoặc Buyer đã hủy.",
        );
      }

      // gọi api ghtk tạo mã vận đơn
      const sellerAddressInfo = {
        fullName: pickupAddress.fullName || seller.fullName || "Tintage Seller",
        phone: pickupAddress.phone || seller.phone,
        addressLine:
          pickupAddress.street ||
          pickupAddress.fullAddress ||
          "Chưa cập nhật số nhà",
        province: pickupAddress.province,
        district: pickupAddress.district,
        ward: pickupAddress.ward,
      };

      const ghtkResult = await createGHTKOrder(subOrder, sellerAddressInfo);

      // cập nhật trạng thái và ghi log
      subOrder.status = "PREPARING";

      subOrder.shippingDetails = {
        trackingCode: ghtkResult.trackingCode,
        provider: "GHTK",
        estimatedDelivery: ghtkResult.estimatedDelivery,
      };

      subOrder.statusHistory.push({
        status: "PREPARING",
        actionBy: "SELLER",
        reason: "Người bán đã xác nhận đơn và tạo mã vận đơn GHTK",
        createdAt: new Date(),
      });

      await subOrder.save({ session });
      await session.commitTransaction();

      res.status(200).json({
        code: "success",
        message: "Xác nhận đơn thành công! Đã tạo mã vận đơn GHTK.",
        data: {
          trackingCode: ghtkResult.trackingCode,
          status: subOrder.status,
          estimatedDelivery: ghtkResult.estimatedDelivery,
        },
      });
    } catch (innerError: any) {
      await session.abortTransaction();
      throw innerError;
    } finally {
      await redisClient.del(lockKey);
    }
  } catch (error: any) {
    console.error("[Confirm Seller Order Error]:", error);

    const isClientError =
      error.message.includes("không tồn tại") ||
      error.message.includes("Vui lòng cập nhật") ||
      error.message.includes("GHTK") ||
      error.message.includes("Không thể xác nhận");

    if (!res.headersSent) {
      res.status(isClientError ? 400 : 500).json({
        code: "error",
        message: error.message || "Lỗi hệ thống Server.",
      });
    }
  } finally {
    session.endSession();
  }
};

export const cancelSellerOrder = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  const session = await mongoose.startSession();

  try {
    const sellerId = req.account?.id;
    const { id: subOrderId } = req.params;
    const { cancelReason } = req.body;

    if (!sellerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    if (
      !cancelReason ||
      typeof cancelReason !== "string" ||
      cancelReason.trim().length < 5
    ) {
      res.status(400).json({
        code: "error",
        message: "Vui lòng nhập lý do hủy chi tiết (ít nhất 5 ký tự).",
      });
      return;
    }

    const lockKey = `lock:suborder:${subOrderId}`;
    const isLocked = await redisClient.set(lockKey, "LOCKED", {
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

    try {
      session.startTransaction();

      // lấy đơn hàng (Chỉ cho phép hủy khi đang PENDING hoặc PREPARING)
      const subOrder = await SubOrder.findOne({
        _id: subOrderId,
        sellerId: sellerId,
        status: { $in: ["PENDING", "PREPARING"] },
      }).session(session);

      if (!subOrder) {
        throw new Error(
          "Không thể hủy: Đơn hàng không tồn tại, đã giao cho vận chuyển hoặc đã bị hủy trước đó.",
        );
      }

      // roll back tồn kho
      if (subOrder.items && subOrder.items.length > 0) {
        const bulkOps = subOrder.items.map((item) => ({
          updateOne: {
            filter: { _id: item.productId },
            update: { $inc: { stock: item.quantity } }, // Trả lại kho
          },
        }));

        await Product.bulkWrite(bulkOps, { session });
      }

      // 🛑update trạng thái đơn hàng
      subOrder.status = "CANCELLED";
      subOrder.cancelReason = cancelReason.trim();
      subOrder.statusHistory.push({
        status: "CANCELLED",
        actionBy: "SELLER",
        reason: cancelReason.trim(),
        createdAt: new Date(),
      });

      await subOrder.save({ session });
      await session.commitTransaction();

      const sellerUser = await AccountUser.findById(sellerId)
        .select("slug")
        .lean();
      invalidateShopCache(sellerId, sellerUser?.slug).catch(console.error);

      res.status(200).json({
        code: "success",
        message: "Đã hủy đơn hàng và hoàn trả tồn kho thành công.",
      });
    } catch (innerError: any) {
      await session.abortTransaction();
      throw innerError;
    } finally {
      await redisClient.del(lockKey);
    }
  } catch (error: any) {
    console.error("[Cancel Seller Order Error]:", error);
    const isClientError = error.message.includes("Không thể hủy");
    if (!res.headersSent) {
      res.status(isClientError ? 400 : 500).json({
        code: "error",
        message: error.message || "Lỗi hệ thống Server.",
      });
    }
  } finally {
    session.endSession();
  }
};

export const getOrderDetails = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const sellerId = req.account?.id;
    const { id: subOrderId } = req.params;

    if (!sellerId || !mongoose.Types.ObjectId.isValid(`${subOrderId}`)) {
      res.status(400).json({ code: "error", message: "Yêu cầu không hợp lệ." });
      return;
    }

    const subOrder = await SubOrder.findOne({
      _id: subOrderId,
      sellerId: sellerId,
    }).lean();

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
    console.error("Lỗi khi lấy chi tiết đơn hàng:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

const patchShopLocationSchema = z.object({
  province: z.string().trim().min(1, "Vui lòng chọn Tỉnh/Thành phố"),
  district: z.string().trim().min(1, "Vui lòng chọn Quận/Huyện"),
  ward: z.string().trim().min(1, "Vui lòng chọn Phường/Xã"),
  street: z.string().trim().min(1, "Vui lòng nhập số nhà, tên đường"),
  fullAddress: z.string().trim().optional(),
});

export const patchShopLocation = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;

    const validationResult = patchShopLocationSchema.safeParse(req.body);
    if (!validationResult.success) {
      const errorMessage =
        validationResult.error.issues[0]?.message ||
        "Dữ liệu địa chỉ không hợp lệ.";
      res.status(400).json({ code: "error", message: errorMessage });
      return;
    }

    const { province, district, ward, street, fullAddress } =
      validationResult.data;

    const computedFullAddress =
      fullAddress || `${street}, ${ward}, ${district}, ${province}`;

    const updatedUser = await AccountUser.findByIdAndUpdate(
      userId,
      {
        $set: {
          shopLocation: {
            province,
            district,
            ward,
            street,
            fullAddress: computedFullAddress,
          },
          isVerifiedSeller: true,
        },
      },
      {
        returnDocument: "after",
        select: "slug shopLocation isVerifiedSeller",
      },
    ).lean();

    if (!updatedUser) {
      res.status(404).json({
        code: "error",
        message: "Không tìm thấy tài khoản người dùng.",
      });
      return;
    }

    await redisClient.del(`cache:user:${userId}`);

    if (userId) {
      Product.updateMany(
        { seller: userId, deleted: false },
        { $set: { location: province } },
      ).catch((err) => console.error("[Sync Product Location Error]:", err));

      invalidateShopCache(userId, updatedUser.slug).catch(console.error);
    }

    res.status(200).json({
      code: "success",
      message: "Cập nhật địa chỉ kho lấy hàng thành công.",
      data: updatedUser.shopLocation,
    });
  } catch (error) {
    console.error("Lỗi khi cập nhật địa chỉ:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};
