export const CACHE_KEYS = {
  // User & Auth
  userProfile: (userId: string) => `user:profile:${userId}`,
  googleAuthLock: (email: string) => `lock:auth:google:${email}`,

  // Seller & Products
  createProductLock: (userId: string) => `lock:create_product:${userId}`,
  productUploadThrottle: (userId: string) =>
    `throttle:product_upload_sig:${userId}`,
} as const;

export const CACHE_TTL = {
  USER_PROFILE: 600,
  GOOGLE_AUTH_LOCK: 10,
  CREATE_PRODUCT_LOCK: 3,
  UPLOAD_THROTTLE: 60,
} as const;
