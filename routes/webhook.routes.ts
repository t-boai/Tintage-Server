import { Router } from "express";

// controllers
import * as webhookControllers from "@/controllers/webhook.controllers";

const router = Router();

router.post("/ghtk", webhookControllers.ghtkWebhook);

export default router;
