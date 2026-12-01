import mongoose from "mongoose";
import { IConversation } from "@/interfaces/ichat.interfaces";

const conversationSchema = new mongoose.Schema<IConversation>(
  {
    buyerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },
    lastMessage: {
      type: String,
      default: "",
      trim: true,
    },
    lastSenderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountUser",
    },
    lastMessageAt: {
      type: Date,
      default: Date.now,
    },
    unreadCountBuyer: {
      type: Number,
      default: 0,
      min: 0,
    },
    unreadCountShop: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  },
);

conversationSchema.index({ buyerId: 1, shopId: 1 }, { unique: true });
conversationSchema.index({ buyerId: 1, lastMessageAt: -1 });
conversationSchema.index({ shopId: 1, lastMessageAt: -1 });

const Conversation = mongoose.model<IConversation>(
  "Conversation",
  conversationSchema,
  "conversations",
);

export default Conversation;
