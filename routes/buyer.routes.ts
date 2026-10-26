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

export default router;
