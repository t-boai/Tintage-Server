export const CACHE_KEYS = {
  // User & Auth
  userProfile: (userId: string) => `user:profile:${userId}`,
  googleAuthLock: (email: string) => `lock:auth:google:${email}`,

  // Seller & Products
  createProductLock: (userId: string) => `lock:create_product:${userId}`,
  productUploadThrottle: (userId: string) =>
    `throttle:product_upload_sig:${userId}`,

  // Public Shop Profile & Catalog
  shopProfile: (slug: string) => `shop:profile:${slug}`,
  shopProductsVersion: (shopId: string) => `shop:products:ver:${shopId}`,
  shopProductsList: (shopId: string, version: string, queryHash: string) =>
    `shop:products:${shopId}:v${version}:${queryHash}`,
  shopPublicRateLimit: (ip: string) => `ratelimit:public_shop:${ip}`,

  // Chat
  chatConvMembers: (conversationId: string) =>
    `chat:conv:members:${conversationId}`,
  chatIdempotency: (clientMessageId: string) => `chat:idem:${clientMessageId}`,
  chatUnreadTotal: (userId: string) => `chat:unread:total:${userId}`,
  chatRateLimit: (userId: string) => `chat:ratelimit:${userId}`,
  chatUserSockets: (userId: string) => `chat:sockets:${userId}`,
  chatUploadThrottle: (userId: string) => `throttle:chat_upload_sig:${userId}`,
} as const;

export const CACHE_TTL = {
  USER_PROFILE: 600,
  GOOGLE_AUTH_LOCK: 10,
  CREATE_PRODUCT_LOCK: 3,
  UPLOAD_THROTTLE: 60,

  // Public Shop TTL
  SHOP_PROFILE: 600, // 10 phút
  SHOP_PRODUCTS_LIST: 180, // 3 phút
  SHOP_RATE_WINDOW: 60, // 60 giây

  // Chat TTL
  CHAT_CONV_MEMBERS: 3600, // 1 giờ
  CHAT_IDEMPOTENCY: 30, // 30 giây chống double-emit khi mạng lag
  CHAT_RATE_WINDOW: 10, // Cửa sổ 10 giây
  CHAT_SOCKET_SET: 86400, // 24 giờ dự phòng nếu server restart đột ngột
} as const;
