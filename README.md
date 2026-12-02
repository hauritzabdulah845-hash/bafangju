# 八方聚共享平台

本仓库收录八方聚共享平台（当前代码基线 **V4.6**）的全栈源码工程与交付文档。

## 目录说明

- `bafangju-server/`：后端服务（Node.js >= 22.5 + Express + 内置 `node:sqlite`）、管理后台（`/admin.html`）、移动端商家 H5 工作台（`/merchant.html`）、品牌官网（`/site/index.html`）、56 个自动化回归测试文件及运维对账工具。详见 [`bafangju-server/README.md`](./bafangju-server/README.md)。
- `bafangju-miniprogram-user/`：**主力微信小程序**（主包 22 个用户端页面 + 分包 `subpkg-merchant` 16 个商家端页面，支持顾客与商家双角色并存）。
- `bafangju-miniprogram-merchant/`：商家端内部派生校验包（16 个页面），**不导入、不上传、不发布**，使用测试 AppID。唯一开发真源为 `bafangju-miniprogram-user/subpkg-merchant/`；修改商家端后执行 `cd bafangju-server && npm run sync:merchant` 自动同步，`npm test` 内置防漂移校验。
- `bafangju-design-tokens/`：跨端共享设计令牌唯一真源（`design-tokens.wxss`，V3.0 枣红体系）。
- `docs/`：域名绑定、ICP 备案、微信支付联调、后台测试用例、**GitHub → 腾讯云一行命令更新指引**等运维文档。
- `docs/交付报告/`：验收汇报、UI 全案、合规核对、全面审查报告、生产部署手册等交付文档。

## 部署更新（方式二：手动确认式）

代码发布分支为 `main`。服务器上日常更新只需一行（详见 [`docs/八方聚_GitHub到腾讯云_一行命令更新指引.md`](./docs/八方聚_GitHub到腾讯云_一行命令更新指引.md)）：

```bash
# 首次（只做一次）
git clone https://github.com/hauritzabdulah845-hash/bafangju.git /opt/bafangju-repo

# 之后每次发布
cd /opt/bafangju-repo && sudo bash bafangju-server/scripts/pull-deploy.sh
```

`pull-deploy.sh` 会先备份数据库，再快进拉取 `main`、同步代码（保留 `data/`、`backups/`、`logs/`、`certs/`）、重装依赖、重建 PM2 进程并做健康检查；**不触碰 nginx 与 SSL 配置**。需要改系统级配置时才用 `bafangju-server/scripts/deploy.sh`。

## 快速自检与启动

```bash
cd bafangju-server
npm ci
npm test              # 全量合规与回归测试
npm run drill         # 月度对账演练（加 --paid-alliance 可演练联盟收费收款闭环）
npm run sync:merchant # 将商家分包真源同步到内部派生校验包（不上传、不发布）
npm start             # 启动服务（默认 :3000）
```

## 安全说明

以下文件按安全规则未纳入仓库：管理员账号密档、`.env.local` 等真实环境变量、证书与私钥、`project.private.config.json`、数据库与测试上传产物、依赖目录、Python 编译缓存及生成压缩包。部署与运维脚本请使用各目录下的 `*.example` 模板或环境变量（如 `BFJ_SSH_HOST`、`ADMIN_PASSWORD`）注入配置。
