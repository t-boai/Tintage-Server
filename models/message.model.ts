import mongoose from "mongoose";
import { IMessage } from "@/interfaces/ichat.interfaces";

const productRefSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true },
    image: { type: String, default: "" },
    slug: { type: String, required: true },
  },
  { _id: false },
);

const messageSchema = new mongoose.Schema<IMessage>(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      required: true,
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },
    receiverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },
    clientMessageId: {
      type: String,
      unique: true,
      sparse: true,
    },
    messageType: {
      type: String,
      enum: ["text", "image"],
      default: "text",
    },
    content: {
      type: String,
      trim: true,
      maxLength: [2000, "Tin nhắn không vượt quá 2000 ký tự"],
      default: "",
    },
    mediaUrl: {
      type: String,
      default: "",
    },
    mediaPublicId: {
      type: String,
      default: "",
    },
    productRef: {
      type: productRefSchema,
      default: null,
    },
    isRead: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  },
);

messageSchema.index({ conversationId: 1, _id: -1 });

const Message = mongoose.model<IMessage>("Message", messageSchema, "messages");

export default Message;
