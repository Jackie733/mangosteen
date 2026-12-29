# Mangosteen ECS 极简盲中继与自建 Bark 部署指南

此部署套件在现有公网 ECS 上运行两个**完全盲盒、零业务状态**的辅助服务（合计内存 < 30MB），不影响原有 Web/PWA + Authelia + WireGuard 入口：

1. **`mangosteen-blind-relay`（`127.0.0.1:8787`）**：仅按不透明 `mailboxId` 转发 Noise 加密二进制帧，不持密钥、不落盘、不可读任何代码/Diff/对话。
2. **`bark-server`（`127.0.0.1:8080`）**：自建开源 Bark 推送服务，配合 App Store 免费 Bark 客户端实现 ¥0 原生锁屏 Time-Sensitive 推送（支持 AES-256-GCM 端到端加密），点击通知通过 `mangosteen://open?...` 拉起原生 iOS App。

## 一键部署步骤

```sh
cd deploy/ecs
echo "MANGOSTEEN_RELAY_TOKEN=$(openssl rand -hex 24)" > .env
docker compose up -d
```

随后按 `nginx-relay.conf.example` 配置 TLS 反向代理（独立子域 `relay.mgs.example.com` 与 `bark.mgs.example.com`，**不要**挂到 Authelia 网关后面）。

## 在各台开发机（Ubuntu / WSL2 / Mac）接入

```sh
# 1. 配置盲中继（主动出站，无需开发机暴露任何公网端口）
mgs mobile relay set wss://relay.mgs.example.com/v1 --token "<MANGOSTEEN_RELAY_TOKEN>"

# 2. 配置自建 Bark 加密推送（--encrypt 会自动生成 32 字节 AES-256-GCM 密钥供填入 iPhone Bark App）
mgs mobile bark set https://bark.mgs.example.com --key "<Bark设备Key>" --encrypt
mgs mobile bark test

# 3. 生成一次性配对二维码/链接并在电脑端核对 6 位确认码批准
mgs mobile pair
```
