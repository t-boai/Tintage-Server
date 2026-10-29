import { Router } from "express";

// controllers
import * as buyerControllers from "@/controllers/buyer.controllers";

// middle
import * as authMiddleWare from "@/middlewares/auth.middlewares";

const router = Router();

router.get(
  "/orders",
  authMiddleWare.verifyToken,
  buyerControllers.getBuyerOrders,
);

router.patch(
  "/orders/:id/cancel",
  authMiddleWare.verifyToken,
  buyerControllers.cancelBuyerOrder,
);

router.patch(
  "/orders/:id/received",
  authMiddleWare.verifyToken,
  buyerControllers.confirmOrderReceived,
);

router.get(
  "/orders/:id",
  authMiddleWare.verifyToken,
  buyerControllers.getBuyerOrderDetails,
);

export default router;
