# Tintage Server — Nền tảng Thương mại Điện tử C2C Đồ Cũ

Hệ thống Backend RESTful API & Real-time Engine cho **Tintage** — sàn thương mại điện tử C2C chuyên biệt cho thời trang và phụ kiện secondhand. Dự án được xây dựng hoàn toàn bằng **TypeScript**, tập trung giải quyết các bài toán thực tế về **chống tranh chấp tồn kho (Race Condition)**, **tối ưu bộ nhớ đệm phân tầng**, **xử lý hàng đợi bất đồng bộ** và **giao tiếp thời gian thực**.

![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-Express_5-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose_9-47A248?style=flat-square&logo=mongodb&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-Upstash_%26_PubSub-DC382D?style=flat-square&logo=redis&logoColor=white)
![BullMQ](https://img.shields.io/badge/BullMQ-Background_Workers-FF4B4B?style=flat-square)
![Socket.IO](https://img.shields.io/badge/Socket.IO-Real--time_Chat-010101?style=flat-square&logo=socketdotio&logoColor=white)

---

## Kiến trúc Hệ thống

```mermaid
flowchart LR
    Client["Next.js Client"] -->|HTTP / REST API| Gateway["Express 5 + Zod + Rate Limiter"]
    Client <-->|WebSocket| Socket["Socket.IO + Redis Adapter"]

    Gateway --> Redis[("Redis Cache & Distributed Locks")]
    Gateway --> Mongo[("MongoDB Replica Set (ACID)")]
    Gateway -->|Enqueue Jobs| BullMQ["BullMQ Workers"]

    BullMQ -->|Tự động hủy đơn sau 15p| Mongo
    BullMQ -->|Dọn rác ảnh thừa| Cloudinary["Cloudinary CDN"]
    BullMQ -->|Gửi email thông báo| Mailer["Nodemailer"]

    Gateway <-->|Thanh toán & IPN| MoMo["MoMo Payment Gateway"]
    Gateway <-->|Tạo vận đơn| GHTK["Giao Hàng Tiết Kiệm API"]
```
