export type SellerRoleType = "individual" | "pro" | "mall";

export interface IAddress {
  fullName: string;
  phone: string;
  province: string;
  district: string;
  ward: string;
  fullAddress: string;
  street: string;
  isDefault: boolean;
}

export interface IShopLocation {
  province: string;
  district: string;
  ward: string;
  street: string;
  fullAddress: string;
}

export interface IAccountUser extends Document {
  fullName: string;
  email: string;
  password?: string;
  authProvider: "local" | "google";
  googleId?: string;
  phone?: string;
  avatar?: string;
  avatarPublicId?: string;
  isActive: boolean;
  isEmailVerified: boolean;
  slug: string;
  refreshToken?: string;
  address?: string[];
  shopLocation?: IShopLocation | null;
  deleted: boolean;
  isVerifiedSeller: boolean;
  sellerRole: SellerRoleType;
  sellerRating: number;
  reviewCount: number;
  createdAt: Date;
  updatedAt: Date;
}
