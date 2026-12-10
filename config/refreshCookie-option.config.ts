import { CookieOptions } from "express";

const isProduction = process.env.NODE_ENV === "production";

export const REFRESH_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
  path: "/auth",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};
