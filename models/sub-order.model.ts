import mongoose, { Schema } from "mongoose";

// interfaces
import { ISubOrder } from "@/interfaces/isub-order.interfaces";

const SubOrderSchema = new Schema<ISubOrder>(
  {
    orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true },
    orderCode: { type: String, required: true },
    buyerId: {
      type: Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },
    sellerId: {
      type: Schema.Types.ObjectId,
      ref: "AccountUser",
      required: true,
    },

    items: [
      {
        productId: { type: Schema.Types.ObjectId, ref: "Product" },
        name: { type: String, required: true },
        price: { type: Number, required: true },
        quantity: { type: Number, required: true },
        size: { type: String, default: "Mặc định" },
        image: { type: String },
      },
    ],

    shippingAddress: {
      fullName: { type: String, required: true },
      phone: { type: String, required: true },
      addressLine: { type: String, required: true },
      province: { type: String, required: true },
      district: { type: String, required: true },
      ward: { type: String, required: true },
    },

    financials: {
      shopSubTotal: { type: Number, required: true },
      shippingFee: { type: Number, required: true },
      shippingDiscount: { type: Number, default: 0 },
      finalShippingFee: { type: Number, required: true },
      platformFee: { type: Number, default: 0 },
      netAmount: { type: Number, default: 0 },
      settlementStatus: {
        type: String,
        enum: ["PENDING", "HOLD", "SETTLED"],
        default: "PENDING",
      },
    },

    shippingMethod: { type: String, required: true },

    shippingDetails: {
      trackingCode: { type: String, default: "" },
      provider: { type: String, default: "GHTK" },
      estimatedDelivery: { type: Date },
    },

    note: { type: String, default: "" },
    status: {
      type: String,
      enum: [
        "PENDING",
        "PREPARING",
        "SHIPPING",
        "DELIVERED",
        "COMPLETED",
        "CANCELLED",
        "RETURNED",
      ],
      default: "PENDING",
    },
    cancelReason: { type: String, default: "" },

    statusHistory: [
      {
        status: { type: String, required: true },
        actionBy: {
          type: String,
          enum: ["SELLER", "BUYER", "SYSTEM", "ADMIN"],
          required: true,
        },
        reason: { type: String, default: "" },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

SubOrderSchema.index({ sellerId: 1, status: 1, createdAt: -1 });
SubOrderSchema.index({ buyerId: 1, status: 1, createdAt: -1 });
SubOrderSchema.index({ orderCode: 1 });

const SubOrder = mongoose.model<ISubOrder>(
  "SubOrder",
  SubOrderSchema,
  "sub-orders",
);

export default SubOrder;
