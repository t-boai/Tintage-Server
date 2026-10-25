import mongoose, { Document } from "mongoose";

export interface ISubOrder extends Document {
  orderId: mongoose.Types.ObjectId;
  orderCode: string;
  buyerId: mongoose.Types.ObjectId;
  sellerId: mongoose.Types.ObjectId;

  items: {
    productId: mongoose.Types.ObjectId;
    name: string;
    price: number;
    quantity: number;
    size: string;
    image: string;
  }[];

  shippingAddress: {
    fullName: string;
    phone: string;
    addressLine: string;
    province: string;
    district: string;
    ward: string;
  };

  financials: {
    shopSubTotal: number;
    shippingFee: number;
    shippingDiscount: number;
    finalShippingFee: number;
    platformFee: number;
    netAmount: number;
    settlementStatus: "PENDING" | "HOLD" | "SETTLED";
  };

  shippingMethod: string;

  shippingDetails: {
    trackingCode: string;
    provider: string;
    estimatedDelivery?: Date;
  };

  note: string;
  status:
    | "PENDING"
    | "PREPARING"
    | "SHIPPING"
    | "DELIVERED"
    | "COMPLETED"
    | "CANCELLED"
    | "RETURNED";

  cancelReason?: string;

  statusHistory: {
    status: string;
    actionBy: "SELLER" | "BUYER" | "SYSTEM" | "ADMIN";
    reason: string;
    createdAt: Date;
  }[];
}
