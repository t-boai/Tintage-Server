import { Router } from "express";
import { optionalAuthMiddleware } from "@/middlewares/optional-auth.middleware";
import {
  shopPublicRateLimiter,
  getShopProfileGet,
  getShopProductsGet,
} from "@/controllers/shop.controllers";

const router = Router();

router.get(
  "/:slug",
  shopPublicRateLimiter,
  optionalAuthMiddleware,
  getShopProfileGet,
);

router.get("/:slug/products", shopPublicRateLimiter, getShopProductsGet);

export default router;
