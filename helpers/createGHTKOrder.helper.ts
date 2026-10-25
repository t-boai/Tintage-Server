import { ghtkAxiosClient } from "@/config/http.config";
import { ISubOrder } from "@/interfaces/isub-order.interfaces";

export const createGHTKOrder = async (
  subOrder: ISubOrder,
  sellerAddress: any,
): Promise<{
  trackingCode: string;
  estimatedDelivery: Date;
  providerFee: number;
}> => {
  try {
    if (process.env.NODE_ENV !== "production") {
      return {
        trackingCode: `GHTK_MOCK_${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
        estimatedDelivery: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
        providerFee: 30000,
      };
    }

    const ghtkToken = process.env.GHTK_API_TOKEN;
    if (!ghtkToken || ghtkToken.trim() === "") {
      throw new Error("Chưa cấu hình Token GHTK trong hệ thống.");
    }

    const products = subOrder.items.map((item) => ({
      name: item.name,
      weight: 0.5,
      quantity: item.quantity,
    }));

    const deliverOption =
      subOrder.shippingMethod === "EXPRESS" ? "xteam" : "none";

    const payload = {
      products,
      order: {
        id: subOrder._id.toString(),
        pick_name: sellerAddress.fullName,
        pick_tel: sellerAddress.phone,
        pick_province: sellerAddress.province,
        pick_district: sellerAddress.district,
        pick_ward: sellerAddress.ward,
        pick_address: sellerAddress.addressLine,

        name: subOrder.shippingAddress.fullName,
        tel: subOrder.shippingAddress.phone,
        province: subOrder.shippingAddress.province,
        district: subOrder.shippingAddress.district,
        ward: subOrder.shippingAddress.ward,
        address: subOrder.shippingAddress.addressLine,

        hamlet: "Khác",
        is_freeship: 1,
        pick_money: 0,
        value: subOrder.financials.shopSubTotal,
        note: subOrder.note || "Hàng dễ vỡ",
        deliver_option: deliverOption,
      },
    };

    const response = await ghtkAxiosClient.post(
      "/services/shipment/order",
      payload,
      {
        headers: { Token: ghtkToken, "Content-Type": "application/json" },
      },
    );

    if (response.data && response.data.success) {
      const ghtkOrder = response.data.order;
      return {
        trackingCode: ghtkOrder.label,
        estimatedDelivery: new Date(ghtkOrder.estimated_deliver_time),
        providerFee: ghtkOrder.fee,
      };
    } else {
      throw new Error(
        response.data?.message || "Lỗi tạo đơn GHTK không xác định.",
      );
    }
  } catch (error: any) {
    console.error(
      "GHTK API Create Order Error:",
      error?.response?.data || error.message,
    );
    throw new Error(
      `Kết nối GHTK thất bại: ${error?.response?.data?.message || error.message}`,
    );
  }
};
