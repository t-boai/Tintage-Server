import { Document, Types } from "mongoose";

export interface IConversation extends Document {
  buyerId: Types.ObjectId;
  shopId: Types.ObjectId;
  lastMessage: string;
  lastSenderId?: Types.ObjectId;
  lastMessageAt: Date;
  unreadCountBuyer: number;
  unreadCountShop: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IProductRef {
  productId: Types.ObjectId;
  name: string;
  price: number;
  image: string;
  slug: string;
}

export interface IMessage extends Document {
  conversationId: Types.ObjectId;
  senderId: Types.ObjectId;
  receiverId: Types.ObjectId;
  clientMessageId?: string;
  messageType: "text" | "image";
  content: string;
  mediaUrl: string;
  mediaPublicId: string;
  productRef?: IProductRef | null;
  isRead: boolean;
  createdAt: Date;
}
