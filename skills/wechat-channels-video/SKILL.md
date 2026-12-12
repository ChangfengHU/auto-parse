---
name: wechat-channels-video
description: 用 AutoParse MCP 从微信视频号公开分享链接获取作品信息和可下载 MP4。
---

# 微信视频号视频解析

版本 1.0.0。依赖 AutoParse 视频号解析 MCP 1.0.0。

1. 输入微信视频号分享链接，形如 https://weixin.qq.com/sph/AbGTcQOaFq。也支持同一个分享页跳转后的预览地址。
2. 调用 parse_wechat_channels_video，传入参数 url。这个工具会将已校验的 MP4 写入服务配置的 R2 媒体存储。
3. 只有 ok 为 true 且有 downloadUrl 才表示取到视频。返回标题、作者、封面、片长与分辨率。需要核对服务版本时调用 get_version。

返回 video_stream_unavailable 时，已有标题和封面表示作品页面可读。请让服务维护方核对托管浏览器 I/O 和腾讯元宝登录态。有 parser_busy 时按返回的 retryAfterSec 等候后再尝试一次。mp4_validation_failed 表示拿到的文件未通过容器和视频流校验。服务不会发布视频、生成草稿或转发登录凭据。
