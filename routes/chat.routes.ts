import { Router } from "express";

// middle
import { verifyToken } from "@/middlewares/auth.middlewares";

// controllers
import {
  getOrCreateConversationPost,
  getMyConversationsGet,
  getMessagesGet,
  getUnreadCountGet,
  getChatUploadSignatureGet,
} from "@/controllers/chat.controllers";

const router = Router();

router.use(verifyToken);

router.post("/conversations", getOrCreateConversationPost);
router.get("/conversations", getMyConversationsGet);
router.get("/messages/:conversationId", getMessagesGet);
router.get("/unread-count", getUnreadCountGet);
router.get("/upload-signature/:conversationId", getChatUploadSignatureGet);

export default router;
