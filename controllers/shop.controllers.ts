import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import crypto from "node:crypto";
import { z } from "zod";

// interfaces & config
import { AccountRequest } from "@/interfaces/request.interfaces";
import { redisClient } from "@/config/redis.config";

// models & const
import AccountUser from "@/models/account-user.model";
import Product from "@/models/products.models";
import { CACHE_KEYS, CACHE_TTL } from "@/constants/cacheKeys";

const slugParamSchema = z
  .string()
  .min(1)
  .max(150)
  .regex(/^[a-z0-9-]+$/, "Slug cửa hàng không hợp lệ");

const shopProductsQuerySchema = z
  .object({
    tab: z.enum(["active", "sold"]).default("active"),
    page: z.coerce.number().int().min(1).max(200).default(1),
    limit: z.coerce.number().int().min(1).max(40).default(20),
    sort: z
      .enum(["newest", "price_asc", "price_desc", "popular"])
      .default("newest"),
    category: z
      .string()
      .refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Danh mục không hợp lệ",
      })
      .optional(),
    minPrice: z.coerce.number().min(0).optional(),
    maxPrice: z.coerce.number().min(0).optional(),
    keyword: z.string().trim().max(100).optional(),
  })
  .refine(
    (data) =>
      data.minPrice === undefined ||
      data.maxPrice === undefined ||
      data.minPrice <= data.maxPrice,
    { message: "Giá tối thiểu không được lớn hơn giá tối đa" },
  );

const escapeRegex = (str: string): string =>
  str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const shopPublicRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.ip ||
      "unknown";
    const key = CACHE_KEYS.shopPublicRateLimit(ip);

    const count = await redisClient.incr(key);
    if (count === 1) {
      await redisClient.expire(key, CACHE_TTL.SHOP_RATE_WINDOW);
    }

    if (count > 60) {
      res.status(429).json({
        code: "error",
        message: "Bạn thao tác quá nhanh, vui lòng thử lại sau 1 phút.",
      });
      return;
    }

    next();
  } catch {
    next(); // Fail-open nếu Redis chập chờn để không chặn khách thật
  }
};

export const invalidateShopCache = async (
  shopId: string,
  shopSlug?: string,
): Promise<void> => {
  try {
    const tasks: Promise<unknown>[] = [
      redisClient.incr(CACHE_KEYS.shopProductsVersion(shopId)),
    ];
    if (shopSlug) {
      tasks.push(redisClient.del(CACHE_KEYS.shopProfile(shopSlug)));
    }
    await Promise.all(tasks);
  } catch (error) {
    console.error("[invalidateShopCache Error]:", error);
  }
};

export const getShopProfileGet = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const parsedSlug = slugParamSchema.safeParse(req.params.slug);
    if (!parsedSlug.success) {
      res.status(400).json({
        code: "error",
        message: "Đường dẫn cửa hàng không hợp lệ.",
      });
      return;
    }

    const slug = parsedSlug.data;
    const viewerId = req.account?.id;
    const profileCacheKey = CACHE_KEYS.shopProfile(slug);

    // Kiểm tra Redis Cache trước
    const cachedRaw = await redisClient.get(profileCacheKey);
    if (cachedRaw) {
      const cachedData = JSON.parse(cachedRaw);
      res.setHeader(
        "Cache-Control",
        "public, max-age=60, stale-while-revalidate=120",
      );
      res.status(200).json({
        code: "success",
        data: {
          ...cachedData,
          isOwner: Boolean(viewerId && viewerId === cachedData.shop.id),
        },
      });
      return;
    }

    // Truy vấn DB với Whitelist Projection (Chống lộ PII & địa chỉ kho chi tiết)
    const shop = await AccountUser.findOne({
      slug,
      isVerifiedSeller: true,
      isActive: true,
      deleted: false,
    })
      .select(
        "_id fullName slug avatar sellerRole sellerRating reviewCount shopLocation.province createdAt",
      )
      .lean();

    if (!shop) {
      res.status(404).json({
        code: "error",
        message: "Cửa hàng không tồn tại hoặc đã tạm ngưng hoạt động.",
      });
      return;
    }

    // Đếm song song sản phẩm Đang bán & Đã bán
    const [activeProducts, soldProducts] = await Promise.all([
      Product.countDocuments({
        seller: shop._id,
        deleted: false,
        isActive: true,
        stock: { $gt: 0 },
      }),
      Product.countDocuments({
        seller: shop._id,
        deleted: false,
        isActive: true,
        stock: { $lte: 0 },
      }),
    ]);

    const payloadToCache = {
      shop: {
        id: shop._id.toString(),
        fullName: shop.fullName,
        slug: shop.slug,
        avatar: shop.avatar || "",
        sellerRole: shop.sellerRole || "individual",
        sellerRating: shop.sellerRating ?? 5.0,
        reviewCount: shop.reviewCount || 0,
        province: shop.shopLocation?.province || "",
        joinedAt: shop.createdAt,
      },
      stats: {
        activeProducts,
        soldProducts,
      },
    };

    await redisClient.set(profileCacheKey, JSON.stringify(payloadToCache), {
      EX: CACHE_TTL.SHOP_PROFILE,
    });

    res.setHeader(
      "Cache-Control",
      "public, max-age=60, stale-while-revalidate=120",
    );
    res.status(200).json({
      code: "success",
      data: {
        ...payloadToCache,
        isOwner: Boolean(viewerId && viewerId === payloadToCache.shop.id),
      },
    });
  } catch (error) {
    console.error("[getShopProfileGet Error]:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi tải thông tin cửa hàng.",
    });
  }
};

// ============================================================================
// 2. LẤY DANH SÁCH SẢN PHẨM CỦA SHOP (GET /shops/:slug/products)
// ============================================================================
export const getShopProductsGet = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const parsedSlug = slugParamSchema.safeParse(req.params.slug);
    if (!parsedSlug.success) {
      res.status(400).json({
        code: "error",
        message: "Đường dẫn cửa hàng không hợp lệ.",
      });
      return;
    }

    const parsedQuery = shopProductsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        code: "error",
        message:
          parsedQuery.error.issues[0]?.message || "Tham số lọc không hợp lệ.",
      });
      return;
    }

    const slug = parsedSlug.data;
    const { tab, page, limit, sort, category, minPrice, maxPrice, keyword } =
      parsedQuery.data;

    // 1. Phân giải slug -> shopId (Tận dụng cache profile nếu có)
    let shopId: string | null = null;
    const cachedProfile = await redisClient.get(CACHE_KEYS.shopProfile(slug));
    if (cachedProfile) {
      shopId = JSON.parse(cachedProfile)?.shop?.id || null;
    } else {
      const shop = await AccountUser.findOne({
        slug,
        isVerifiedSeller: true,
        isActive: true,
        deleted: false,
      })
        .select("_id")
        .lean();
      shopId = shop?._id.toString() || null;
    }

    if (!shopId) {
      res.status(404).json({
        code: "error",
        message: "Cửa hàng không tồn tại.",
      });
      return;
    }

    // 2. Kiểm tra Cache Versioning theo tổ hợp bộ lọc
    const version =
      (await redisClient.get(CACHE_KEYS.shopProductsVersion(shopId))) || "1";
    const queryHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          tab,
          page,
          limit,
          sort,
          category: category || "",
          minPrice: minPrice ?? "",
          maxPrice: maxPrice ?? "",
          keyword: keyword || "",
        }),
      )
      .digest("hex")
      .slice(0, 16);

    const listCacheKey = CACHE_KEYS.shopProductsList(
      shopId,
      version,
      queryHash,
    );
    const cachedList = await redisClient.get(listCacheKey);
    if (cachedList) {
      res.setHeader(
        "Cache-Control",
        "public, max-age=30, stale-while-revalidate=60",
      );
      res.status(200).json({
        code: "success",
        data: JSON.parse(cachedList),
      });
      return;
    }

    // Xây dựng Query an toàn
    const filter: Record<string, unknown> = {
      seller: new mongoose.Types.ObjectId(shopId),
      deleted: false,
      isActive: true,
      stock: tab === "sold" ? { $lte: 0 } : { $gt: 0 },
    };

    if (category) {
      filter.category = new mongoose.Types.ObjectId(category);
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      const priceRange: Record<string, number> = {};
      if (minPrice !== undefined) priceRange.$gte = minPrice;
      if (maxPrice !== undefined) priceRange.$lte = maxPrice;
      filter.price = priceRange;
    }

    if (keyword && keyword.length > 0) {
      const safeRegex = new RegExp(escapeRegex(keyword), "i");
      filter.$or = [{ name: safeRegex }, { brand: safeRegex }];
    }

    const sortMap: Record<string, Record<string, 1 | -1>> = {
      newest: { createdAt: -1 },
      price_asc: { price: 1, _id: -1 },
      price_desc: { price: -1, _id: -1 },
      popular: { hotScore: -1, createdAt: -1 },
    };

    const skip = (page - 1) * limit;

    const [rawProducts, totalItems] = await Promise.all([
      Product.find(filter)
        .sort(sortMap[sort])
        .skip(skip)
        .limit(limit)
        .select(
          "_id name slug brand price originalPrice discount condition size images stock likesCount location createdAt",
        )
        .lean(),
      Product.countDocuments(filter),
    ]);

    const products = rawProducts.map((p) => ({
      id: p._id.toString(),
      name: p.name,
      slug: p.slug,
      brand: p.brand,
      price: p.price,
      originalPrice: p.originalPrice || 0,
      discount: p.discount || 0,
      condition: p.condition,
      size: p.size || "",
      thumbnail: p.images?.[0]?.url || "",
      images: p.images || [],
      stock: p.stock,
      isSold: p.stock <= 0,
      likesCount: p.likesCount || 0,
      location: p.location || "",
      createdAt: p.createdAt,
    }));

    const responseData = {
      products,
      pagination: {
        page,
        limit,
        totalItems,
        totalPages: Math.ceil(totalItems / limit),
      },
    };

    await redisClient.set(listCacheKey, JSON.stringify(responseData), {
      EX: CACHE_TTL.SHOP_PRODUCTS_LIST,
    });

    res.setHeader(
      "Cache-Control",
      "public, max-age=30, stale-while-revalidate=60",
    );
    res.status(200).json({
      code: "success",
      data: responseData,
    });
  } catch (error) {
    console.error("[getShopProductsGet Error]:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống khi tải danh sách sản phẩm của cửa hàng.",
    });
  }
};
