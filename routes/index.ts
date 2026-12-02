import { NextFunction, Request, Response, Router } from "express";

// Route
import userRoutes from "@/routes/user.routes";
import authRoutes from "@/routes/auth.routes";
import homeRoutes from "@/routes/home.routes";
import heartRoutes from "@/routes/heart.routes";
import cartRoutes from "@/routes/cart.routes";
import productRoutes from "@/routes/product.routes";
import checkoutRoutes from "@/routes/checkout.routes";
import paymentRoutes from "@/routes/payment.routes";
import orderRoutes from "@/routes/order.routes";
import sellerRoutes from "@/routes/seller.routes";
import buyerRoutes from "@/routes/buyer.routes";
import chatRoutes from "@/routes/chat.routes";
import shopRoutes from "@/routes/shop.routes";
import webhookRoutes from "@/routes/webhook.routes";

const router: Router = Router();

router.use((req: Request, res: Response, next: NextFunction): void => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.use("/user", userRoutes);
router.use("/auth", authRoutes);
router.use("/home", homeRoutes);
router.use("/heart", heartRoutes);
router.use("/cart", cartRoutes);
router.use("/product", productRoutes);
router.use("/checkout", checkoutRoutes);
router.use("/payment", paymentRoutes);
router.use("/order", orderRoutes);
router.use("/seller", sellerRoutes);
router.use("/buyer", buyerRoutes);
router.use("/webhook", webhookRoutes);
router.use("/chat", chatRoutes);
router.use("/shop", shopRoutes);

export default router;
