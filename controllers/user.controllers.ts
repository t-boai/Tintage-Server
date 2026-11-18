import { Request, Response } from "express";

//
import axios from "axios";
import { OAuth2Client } from "google-auth-library";

// Model
import AccountUser from "@/models/account-user.model";

// Bcrypt
import bcrypt from "bcryptjs";

// JWT
import jwt from "jsonwebtoken";

// validates
import { addAddressSchema } from "@/validates/addAddressSchema.validate";

// mongoose
import mongoose from "mongoose";

// configs & const
import { REFRESH_COOKIE_OPTIONS } from "@/config/refreshCookie-option.config";
import { redisClient, SAFE_UNLOCK_LUA } from "@/config/redis.config";
import { CACHE_KEYS, CACHE_TTL } from "@/constants/cacheKeys";

// Interface
import { AccountRequest } from "@/interfaces/request.interfaces";

// z & crypto
import z from "zod";
import { randomUUID } from "node:crypto";

// helper
import { getOtpEmailHtml, sendMail } from "@/helpers/mail.helper";
import { generateRandomNumber } from "@/helpers/generate.helper";
import { generateUploadSignature } from "@/helpers/cloudinary.helper";

// queue
import { fileCleanupQueue } from "@/queues/fileCleanup.queue";

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Định dạng email không hợp lệ"),
  password: z.string().min(1, "Vui lòng nhập mật khẩu"),
});

const registerSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(1, "Vui lòng nhập họ và tên")
      .max(100, "Họ tên không vượt quá 100 ký tự"),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email("Định dạng email không hợp lệ"),
    password: z.string().min(6, "Mật khẩu phải có ít nhất 6 ký tự"),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Mật khẩu chưa trùng khớp. Vui lòng thử lại <3",
    path: ["confirmPassword"],
  });

const updateProfileSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(2, "Họ tên quá ngắn.")
      .max(100, "Họ tên không được vượt quá 100 ký tự.")
      .optional(),
    avatar: z
      .string()
      .trim()
      .url("Đường dẫn ảnh đại diện không hợp lệ.")
      .optional()
      .or(z.literal("")),
  })
  .strict();

const requestChangeOtpSchema = z.object({
  currentPassword: z.string().min(1, "Vui lòng nhập mật khẩu hiện tại."),
});

const verifyChangeOtpSchema = z.object({
  otp: z.string().length(6, "Mã OTP phải bao gồm 6 chữ số."),
});

const changePasswordSchema = z
  .object({
    actionToken: z.string().min(1, "Thiếu Action Token."),
    newPassword: z.string().min(6, "Mật khẩu mới phải từ 6 ký tự."),
    confirmPassword: z.string().min(1, "Vui lòng xác nhận mật khẩu mới."),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: "Mật khẩu xác nhận không khớp.",
    path: ["confirmPassword"],
  });

const updateAvatarSchema = z
  .object({
    avatarUrl: z.string().url("Link avatar không hợp lệ."),
    avatarPublicId: z.string().min(1, "Thiếu Public ID của ảnh."),
  })
  .strict();

export const registerPost = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const validationResult = registerSchema.safeParse(req.body);

    if (!validationResult.success) {
      // Dùng .issues thay vì .errors để tương thích với mọi phiên bản Type của Zod
      const errorMessage =
        validationResult.error.issues[0]?.message || "Dữ liệu không hợp lệ";
      res.status(400).json({
        code: "error",
        message: errorMessage,
      });
      return;
    }

    const { fullName, email, password } = req.body;

    const existAccount = await AccountUser.findOne({
      email,
      deleted: false,
    }).lean();

    if (existAccount) {
      res.status(400).json({
        code: "error",
        message: "Tài khoản đã tồn tại. Vui lòng thử lại <3",
      });
      return;
    }

    // Mã hóa MK với Bcryptjs
    const salt = await bcrypt.genSalt(10);
    const hashPassword = await bcrypt.hash(password, salt);

    // Random avt
    const randomAvt = `${process.env.API_AVT}${email}`;

    // Save in DB
    const newAccount = new AccountUser({
      fullName,
      password: hashPassword,
      authProvider: "local",
      email,
      avatar: randomAvt,
    });

    await newAccount.save();

    res.status(201).json({
      code: "success",
      message: "Đăng kí tài khoản thành công <3",
    });
  } catch (error) {
    console.log("Lỗi đăng kí: ", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống server. Vui lòng thử lại sau <3",
    });
  }
};

export const loginPost = async (req: Request, res: Response): Promise<void> => {
  try {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        code: "error",
        message: parseResult.error.issues[0]?.message || "Dữ liệu không hợp lệ",
      });
      return;
    }

    const { email, password } = parseResult.data;

    const existAccount = await AccountUser.findOne({
      email: email,
      deleted: false,
    }).select(
      "+password shopLocation isVerifiedSeller sellerRole fullName avatar email isActive",
    );

    if (!existAccount) {
      res.status(400).json({
        code: "error",
        message:
          "Email hoặc mật khẩu không chính xác. Vui lòng kiểm tra lại <3",
      });
      return;
    }

    if (!existAccount.isActive) {
      res.status(403).json({
        code: "error",
        message: "Tài khoản của bạn đã bị khóa. Vui lòng liên hệ CSKH <3",
      });
      return;
    }

    const isPasswordValid = await bcrypt.compare(
      password,
      `${existAccount.password}`,
    );

    if (!isPasswordValid) {
      res.status(400).json({
        code: "error",
        message: "Email hoặc mật khẩu không chính xác. Vui lòng thử lại <3",
      });
      return;
    }

    const accessToken = jwt.sign(
      {
        id: existAccount.id || existAccount._id,
        email: existAccount.email,
        role: existAccount.sellerRole, // Thêm role
        isVerifiedSeller: existAccount.isVerifiedSeller, // Thêm chốt chặn FE
      },
      `${process.env.JWT_ACCESS_SECRET}`,
      { expiresIn: "15m" },
    );

    // Create Refresh Token
    const refreshToken = jwt.sign(
      { id: existAccount.id || existAccount._id },
      `${process.env.JWT_REFRESH_SECRET}`,
      { expiresIn: "7d" },
    );

    // Save Refresh in DB
    await AccountUser.updateOne(
      { _id: existAccount._id },
      { $set: { refreshToken: refreshToken } },
    );

    // Save Refresh Token in HTTP-Only
    res.cookie("refreshToken", refreshToken, REFRESH_COOKIE_OPTIONS);

    // Đồng bộ Response data với Google Login
    const userResponse = {
      id: existAccount._id,
      fullName: existAccount.fullName,
      email: existAccount.email,
      avatar: existAccount.avatar,
      isVerifiedSeller: existAccount.isVerifiedSeller,
      hasShopLocation: Boolean(existAccount.shopLocation?.province),
    };

    res.status(200).json({
      code: "success",
      message: "Đăng nhập thành công <3",
      accessToken,
      user: userResponse,
    });
  } catch (error) {
    console.log("Lỗi đăng nhập: ", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi hệ thống Server.",
    });
  }
};

export const googleLoginPost = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const token = req.body.idToken;

  if (!token) {
    res
      .status(400)
      .json({ code: "error", message: "Thiếu mã xác thực Google." });
    return;
  }

  try {
    const googleRes = await axios.get(
      "https://www.googleapis.com/oauth2/v3/userinfo",
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );

    const payload = googleRes.data;

    if (!payload || !payload.email || !payload.email_verified) {
      res.status(400).json({
        code: "error",
        message: "Tài khoản Google chưa được xác thực email.",
      });
      return;
    }

    const { sub: googleId, email, name, picture } = payload;
    const cleanEmail = email.toLowerCase().trim();

    const lockIdentifier = randomUUID();
    const lockKey = `lock:auth:google:${cleanEmail}`;
    const acquired = await redisClient.set(lockKey, lockIdentifier, {
      NX: true,
      EX: 10,
    });

    if (!acquired) {
      res.status(429).json({
        code: "error",
        message: "Hệ thống đang xử lý, vui lòng không gửi liên tục.",
      });
      return;
    }

    try {
      // xử lý Account Linking & Chống Pre-ATO
      let user = await AccountUser.findOne({
        email: cleanEmail,
        deleted: false,
      });

      if (!user) {
        user = new AccountUser({
          fullName: name || "Người dùng",
          email: cleanEmail,
          googleId,
          authProvider: "google",
          avatar: picture || `${process.env.API_AVT}${cleanEmail}`,
          isEmailVerified: true,
        });
        await user.save();
      } else {
        let isModified = false;

        if (!user.isEmailVerified) {
          user.password = undefined;
          user.authProvider = "google";
          user.isEmailVerified = true;
          user.googleId = googleId;
          user.fullName = name || user.fullName;
          user.avatar = picture || user.avatar;
          isModified = true;
        } else {
          if (!user.googleId) {
            user.googleId = googleId;
            isModified = true;
          }
        }

        if (isModified) {
          await user.save();
        }
      }

      if (!user.isActive) {
        res.status(403).json({
          code: "error",
          message: "Tài khoản của bạn đã bị khóa bởi quản trị viên.",
        });
        return;
      }

      const accessToken = jwt.sign(
        {
          id: user._id,
          email: user.email,
          role: user.sellerRole,
          isVerifiedSeller: user.isVerifiedSeller,
        },
        process.env.JWT_ACCESS_SECRET as string,
        { expiresIn: "15m" },
      );

      const refreshToken = jwt.sign(
        { id: user._id },
        process.env.JWT_REFRESH_SECRET as string,
        { expiresIn: "7d" },
      );

      user.refreshToken = refreshToken;
      await user.save();

      res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      res.status(200).json({
        code: "success",
        message: "Đăng nhập Google thành công.",
        data: {
          accessToken,
          user: {
            id: user._id,
            fullName: user.fullName,
            email: user.email,
            avatar: user.avatar,
            isVerifiedSeller: user.isVerifiedSeller,
            hasShopLocation: Boolean(user.shopLocation?.province),
          },
        },
      });
    } finally {
      await redisClient
        .eval(SAFE_UNLOCK_LUA, {
          keys: [lockKey],
          arguments: [lockIdentifier],
        })
        .catch(console.error);
    }
  } catch (error) {
    console.error("Lỗi xác thực google:", error);
    res.status(500).json({
      code: "error",
      message: "Lỗi xác thực hệ thống. Vui lòng thử lại sau.",
    });
  }
};

export const profile = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const cacheKey = CACHE_KEYS.userProfile(userId);
    const cachedProfile = await redisClient.get(cacheKey);

    if (cachedProfile) {
      res.status(200).json({
        code: "success",
        message: "Lấy thông tin thành công <3",
        data: JSON.parse(cachedProfile),
      });
      return;
    }

    const user = await AccountUser.findOne({
      _id: userId,
      deleted: false,
    })
      .select("-password -refreshToken -deleted")
      .lean();

    if (!user) {
      res.status(404).json({
        code: "error",
        message: "Không tìm thấy tài khoản.",
      });
      return;
    }

    const formattedAddresses = (user.address || []).map((addr: any) => ({
      ...addr,
      id: addr._id.toString(),
    }));

    const { _id, address, ...restUser } = user as any;
    const profileData = {
      id: _id.toString(),
      ...restUser,
      address: formattedAddresses,
    };

    await redisClient
      .set(cacheKey, JSON.stringify(profileData), {
        EX: CACHE_TTL.USER_PROFILE,
      })
      .catch(console.error);

    res.status(200).json({
      code: "success",
      message: "Lấy thông tin thành công <3",
      data: profileData,
    });
  } catch (error) {
    console.error("[Get Profile Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const updateProfile = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = updateProfileSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        code: "error",
        message:
          parseResult.error.issues[0]?.message || "Dữ liệu không hợp lệ.",
      });
      return;
    }

    const updateData = parseResult.data;
    if (Object.keys(updateData).length === 0) {
      res.status(400).json({
        code: "error",
        message: "Không có dữ liệu nào được thay đổi.",
      });
      return;
    }

    const updatedUser = await AccountUser.findOneAndUpdate(
      { _id: userId, deleted: false },
      { $set: updateData },
      { new: true, runValidators: true },
    )
      .select("-password -refreshToken -deleted")
      .lean();

    if (!updatedUser) {
      res
        .status(404)
        .json({ code: "error", message: "Không tìm thấy tài khoản." });
      return;
    }

    // Cache-Aside Pattern
    const cacheKey = `user:profile:${userId}`;
    await redisClient.del(cacheKey).catch(console.error);

    const formattedAddresses = (updatedUser.address || []).map((addr: any) => ({
      ...addr,
      id: addr._id.toString(),
    }));

    const { _id, address, ...restUser } = updatedUser as any;

    res.status(200).json({
      code: "success",
      message: "Cập nhật hồ sơ thành công!",
      data: { id: _id.toString(), ...restUser, address: formattedAddresses },
    });
  } catch (error) {
    console.error("[Update Profile Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

const MAX_address = 5;

export const addAddress = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = addAddressSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        code: "error",
        message:
          parseResult.error.issues[0]?.message || "Dữ liệu không hợp lệ.",
      });
      return;
    }

    const { isDefault, province, district, ward, street, ...restAddressData } =
      parseResult.data;

    const fullAddress = `${street}, ${ward}, ${district}, ${province}`;
    const newAddressId = new mongoose.Types.ObjectId();
    const newAddress = {
      _id: newAddressId,
      ...restAddressData,
      province,
      district,
      ward,
      street,
      fullAddress,
      isDefault,
    };

    if (isDefault) {
      const updatedUser = await AccountUser.findOneAndUpdate(
        {
          _id: userId,
          $expr: {
            $lt: [{ $size: { $ifNull: ["$address", []] } }, MAX_address],
          },
        },
        [
          {
            $set: {
              address: {
                $concatArrays: [
                  {
                    $map: {
                      input: { $ifNull: ["$address", []] },
                      as: "addr",
                      in: { $mergeObjects: ["$$addr", { isDefault: false }] },
                    },
                  },
                  [{ ...newAddress, isDefault: true }],
                ],
              },
            },
          },
        ],
        { new: false, updatePipeline: true },
      );

      if (!updatedUser) {
        return handleFailedUpdate(userId, res);
      }
    } else {
      const pushResult = await AccountUser.findOneAndUpdate(
        {
          _id: userId,
          "address.0": { $exists: true },
          $expr: { $lt: [{ $size: "$address" }, MAX_address] },
        },
        {
          $push: { address: { ...newAddress, isDefault: false } },
        },
        { new: false },
      );

      if (!pushResult) {
        const firstInsert = await AccountUser.findOneAndUpdate(
          {
            _id: userId,
            $or: [{ address: { $size: 0 } }, { address: { $exists: false } }],
          },
          {
            $push: { address: { ...newAddress, isDefault: true } },
          },
          { new: false },
        );

        if (!firstInsert) {
          return handleFailedUpdate(userId, res);
        }

        newAddress.isDefault = true;
      }
    }

    // Xóa cache profile trên Redis để đồng bộ địa chỉ mới nhất
    await redisClient.del(`user:profile:${userId}`).catch(console.error);

    const { _id, ...restDataFE } = newAddress;
    const responseData = {
      id: _id.toString(),
      ...restDataFE,
    };

    res.status(201).json({
      code: "success",
      message: "Thêm địa chỉ thành công.",
      data: responseData,
    });
  } catch (error: any) {
    console.error("Lỗi khi thêm địa chỉ: ", error.message || error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống." });
  }
};

async function handleFailedUpdate(
  userId: string,
  res: Response,
): Promise<void> {
  const user = await AccountUser.findById(userId).select("address").lean();
  if (!user) {
    res
      .status(404)
      .json({ code: "error", message: "Không tìm thấy tài khoản." });
    return;
  }
  if ((user.address?.length || 0) >= MAX_address) {
    res.status(400).json({
      code: "error",
      message: `Bạn chỉ được tạo tối đa ${MAX_address} địa chỉ. Vui lòng xóa bớt địa chỉ cũ.`,
    });
    return;
  }
  res.status(409).json({
    code: "error",
    message: "Thao tác bị gián đoạn, vui lòng thử lại.",
  });
}

export const requestChangePasswordOtp = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = requestChangeOtpSchema.safeParse(req.body);
    if (!parseResult.success) {
      res
        .status(400)
        .json({ code: "error", message: parseResult.error.issues[0]?.message });
      return;
    }
    const { currentPassword } = parseResult.data;

    const user = await AccountUser.findById(userId)
      .select("+password isEmailVerified email")
      .lean();
    if (!user) {
      res
        .status(404)
        .json({ code: "error", message: "Tài khoản không tồn tại." });
      return;
    }

    if (!user.isEmailVerified) {
      res.status(403).json({
        code: "EMAIL_NOT_VERIFIED",
        message:
          "Email chưa được xác thực. Vui lòng xác thực email trước khi đổi mật khẩu.",
      });
      return;
    }

    const isPasswordValid = await bcrypt.compare(
      currentPassword,
      `${user.password}`,
    );
    if (!isPasswordValid) {
      res
        .status(400)
        .json({ code: "error", message: "Mật khẩu hiện tại không chính xác." });
      return;
    }

    const cooldownKey = `cooldown:change_pwd:${userId}`;
    const acquiredCooldown = await redisClient.set(cooldownKey, "LOCKED", {
      NX: true,
      EX: 60,
    });

    if (!acquiredCooldown) {
      res.status(429).json({
        code: "error",
        message: "Vui lòng đợi 60 giây trước khi yêu cầu lại mã OTP.",
      });
      return;
    }

    const otp = generateRandomNumber(6);
    const otpKey = `change_pwd:otp:${userId}`;
    const attemptsKey = `change_pwd:attempts:${userId}`;

    // Reset OTP và xóa số lần nhập sai
    await Promise.all([
      redisClient.set(otpKey, otp, { EX: 300 }),
      redisClient.del(attemptsKey), // Xóa attempts cũ
    ]);

    const subject = `Mã OTP Đổi mật khẩu - Tintage`;
    const htmlContent = getOtpEmailHtml(
      otp,
      "Chúng tôi nhận được yêu cầu đổi mật khẩu cho tài khoản của bạn. Vui lòng sử dụng mã xác thực dưới đây để tiếp tục:",
    );

    sendMail(user.email, subject, htmlContent).catch((err) =>
      console.error("[Email Sending Failed]:", err),
    );

    res.status(200).json({
      code: "success",
      message: `Mã OTP đã được gửi đến email ${user.email}`,
    });
  } catch (error) {
    console.error("[Request Change Pwd OTP Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const verifyChangePasswordOtp = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = verifyChangeOtpSchema.safeParse(req.body);
    if (!parseResult.success) {
      res
        .status(400)
        .json({ code: "error", message: parseResult.error.issues[0]?.message });
      return;
    }
    const { otp } = parseResult.data;

    const otpKey = `change_pwd:otp:${userId}`;
    const attemptsKey = `change_pwd:attempts:${userId}`;

    //  chống brute-force bằng atomic (incr trước mới check)
    const attempts = await redisClient.incr(attemptsKey);
    // Nếu là lần sai đầu tiên, set TTL cho attemptsKey bằng với OTP (300s)
    if (attempts === 1) {
      await redisClient.expire(attemptsKey, 300);
    }

    if (attempts > 5) {
      await redisClient.del(otpKey);
      await redisClient.del(attemptsKey);
      res.status(429).json({
        code: "error",
        message:
          "Bạn đã nhập sai quá 5 lần. OTP đã bị hủy, vui lòng xin lại mã mới.",
      });
      return;
    }

    const storedOtp = await redisClient.get(otpKey);
    if (!storedOtp) {
      res.status(400).json({
        code: "error",
        message: "Mã OTP đã hết hạn hoặc không tồn tại.",
      });
      return;
    }

    if (storedOtp !== otp) {
      res.status(400).json({
        code: "error",
        message: `Mã OTP không chính xác. Bạn còn ${5 - attempts} lần thử.`,
      });
      return;
    }

    // ĐÚNG OTP -> Xóa
    await Promise.all([redisClient.del(otpKey), redisClient.del(attemptsKey)]);

    //  cấp action token
    const jti = randomUUID();
    const actionToken = jwt.sign(
      { id: userId, purpose: "CHANGE_PASSWORD_CONFIRMED", jti },
      `${process.env.JWT_ACCESS_SECRET}`,
      { expiresIn: "10m" },
    );

    // Lưu jti vào Redis để token Chỉ dùng 1 lần
    await redisClient.set(`valid_action_token:${jti}`, "VALID", { EX: 600 });

    res.status(200).json({
      code: "success",
      message: "Xác thực OTP thành công.",
      data: { actionToken },
    });
  } catch (error) {
    console.error("[Verify Change Pwd OTP Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const executeChangePassword = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = changePasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      res
        .status(400)
        .json({ code: "error", message: parseResult.error.issues[0]?.message });
      return;
    }
    const { actionToken, newPassword } = parseResult.data;

    let decoded: any;
    try {
      decoded = jwt.verify(actionToken, `${process.env.JWT_ACCESS_SECRET}`);
      if (
        decoded.purpose !== "CHANGE_PASSWORD_CONFIRMED" ||
        decoded.id !== userId
      ) {
        throw new Error("Invalid Token Context");
      }
    } catch (err) {
      res.status(403).json({
        code: "error",
        message: "Phiên đổi mật khẩu không hợp lệ hoặc đã hết hạn.",
      });
      return;
    }

    // Lấy user và kiểm tra mật khẩu cũ
    const user = await AccountUser.findById(userId).select("+password").lean();
    if (!user) {
      res
        .status(404)
        .json({ code: "error", message: "Tài khoản không tồn tại." });
      return;
    }

    const isSamePassword = await bcrypt.compare(
      newPassword,
      `${user.password}`,
    );
    if (isSamePassword) {
      res.status(400).json({
        code: "error",
        message: "Mật khẩu mới không được trùng với mật khẩu hiện tại.",
      });
      return;
    }

    // đã qua hết validate -> burn token (atomic)
    const jtiKey = `valid_action_token:${decoded.jti}`;
    const isTokenValidAndBurned = await redisClient.del(jtiKey);

    if (!isTokenValidAndBurned) {
      res.status(403).json({
        code: "error",
        message: "Phiên đổi mật khẩu đã được sử dụng.",
      });
      return;
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await AccountUser.updateOne(
      { _id: userId },
      {
        $set: {
          password: hashedPassword,
          refreshToken: "",
        },
      },
    );

    res.clearCookie("refreshToken", REFRESH_COOKIE_OPTIONS);
    await redisClient.del(`user:profile:${userId}`).catch(console.error);

    res.status(200).json({
      code: "success",
      message:
        "Đổi mật khẩu thành công. Vui lòng đăng nhập lại với mật khẩu mới.",
    });
  } catch (error) {
    console.error("[Execute Change Pwd Error]:", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const getAvatarSignature = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    // throttling
    const throttleKey = `throttle:upload_sig:${userId}`;
    const requests = await redisClient.incr(throttleKey);

    if (requests === 1) {
      await redisClient.expire(throttleKey, 60); // Reset sau 60s
    }

    if (requests > 3) {
      res.status(429).json({
        code: "error",
        message: "Bạn thao tác quá nhanh. Vui lòng đợi 1 phút.",
      });
      return;
    }

    // Tách thư mục theo ID người dùng
    const folderName = `AVT/user_${userId}`;

    // Gắn strict thông số vào signature
    const uploadData = generateUploadSignature(folderName);

    res.status(200).json({
      code: "success",
      message: "Tạo signature thành công.",
      data: uploadData,
    });
  } catch (error) {
    console.error("Get Avatar Signature Error: ", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};

export const updateAvatar = async (
  req: AccountRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = req.account?.id;
    if (!userId) {
      res.status(401).json({ code: "error", message: "Vui lòng đăng nhập." });
      return;
    }

    const parseResult = updateAvatarSchema.safeParse(req.body);
    if (!parseResult.success) {
      res
        .status(400)
        .json({ code: "error", message: parseResult.error.issues[0]?.message });
      return;
    }
    const { avatarUrl, avatarPublicId } = parseResult.data;

    // check chủ file (spoofing check)
    const expectedPrefix = `AVT/user_${userId}/`;
    if (!avatarPublicId.startsWith(expectedPrefix)) {
      res
        .status(403)
        .json({ code: "error", message: "Nguồn ảnh không hợp lệ." });
      return;
    }

    const oldUser = await AccountUser.findOneAndUpdate(
      { _id: userId, deleted: false },
      {
        $set: {
          avatar: avatarUrl,
          avatarPublicId: avatarPublicId,
        },
      },
    )
      .select("avatarPublicId")
      .lean();

    if (!oldUser) {
      res
        .status(404)
        .json({ code: "error", message: "Tài khoản không tồn tại." });
      return;
    }

    // delete cache
    await redisClient.del(`user:profile:${userId}`).catch(console.error);

    res.status(200).json({
      code: "success",
      message: "Cập nhật ảnh đại diện thành công!",
      data: { avatar: avatarUrl },
    });

    // delete ảnh cũ
    const oldPublicId = oldUser.avatarPublicId;

    if (oldPublicId && oldPublicId !== avatarPublicId) {
      await fileCleanupQueue
        .add(
          `delete-cloudinary-image`,
          { publicId: oldPublicId },
          {
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: true,
          },
        )
        .catch((err) => console.error("Lỗi đẩy Queue xóa ảnh:", err));
    }
  } catch (error) {
    console.error("Update Avatar Error: ", error);
    res.status(500).json({ code: "error", message: "Lỗi hệ thống Server." });
  }
};
