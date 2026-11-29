# 多人版微信云开发配置

**多人模式需自行开通并配置腾讯云的微信小程序云开发服务（CloudBase）。** 长期正式使用需自行购买云开发套餐并承担费用。符合平台条件时可先用免费体验环境测试，具体套餐和计费规则见[腾讯云云开发定价](https://buy.cloud.tencent.com/price/tcb)。

从空的 CloudBase 环境部署这份源码。单人版可以保留 `core/cloud.js` 中的空环境 ID。

## 初始化

1. 用自己的 AppID 导入小程序，开通微信云开发，并建立测试环境。
2. 把该环境 ID 填入 `core/cloud.js` 的 `ENV`。上传云函数时选择同一个环境。
3. 在数据库创建下列集合，并将客户端读写都设为禁止。小程序通过校验微信身份和成员权限的云函数访问数据。

## 数据库集合

| 集合 | 用途 |
| --- | --- |
| `shops`、`shop_codes` | 摊位及加入码 |
| `members`、`member_names`、`join_limits` | 成员、称呼唯一性、加入频率控制 |
| `app_config` | 版本与报表覆盖配置 |
| `products`、`categories` | 商品与分类 |
| `stock_snap`、`stock_outbox` | 库存快照与流水 |
| `orders`、`payment_events` | 订单与实收事件 |
| `report_changes`、`report_days`、`report_backfill` | 统计变更、日报与补齐进度 |

在 `app_config` 中建立文档 `client_version`，设置 `minClientVersion` 为字符串 `0.9.5`。

## 数据库索引

索引按表中的字段顺序设置。未标注的字段使用升序。索引属性选「非唯一」，同一字段组合与方向已有索引时可复用。

### 同步与库存基础索引

| 集合 | 索引字段 |
| --- | --- |
| `members` | `shopId` |
| `products` | `shopId`、`_id`（`_id` 升序，完整资源分页） |
| `categories` | `shopId`、`_id`（`_id` 升序，完整资源分页） |
| `stock_snap` | `shopId`、`_id`（`_id` 升序，完整资源分页） |
| `orders` | `shopId`, `updatedAt`, `_id`（均升序） |
| `orders` | `shopId`, `operator`, `updatedAt`, `_id`（均升序） |
| `orders` | `shopId`, `status`, `createdAt` |
| `orders` | `shopId`, `status`, `payMethod`, `settled`, `createdAt` |
| `orders` | `shopId`、`createdAt`、`_id`（后两项降序，历史订单及全量对账） |
| `orders` | `shopId`、`operator`、`createdAt`、`_id`（后两项降序，店员历史订单） |
| `orders` | `shopId`、`payMethod`、`_id`（`_id` 升序，旧赊账资料迁移） |
| `orders` | `shopId`、`operator`、`status`、`payMethod`、`settled`（本人全部未收赊账汇总） |
| `stock_outbox` | `shopId`, `createdAt`, `_id`（均升序） |
| `stock_outbox` | `shopId`、`createdAt`、`_id`（后两项降序，历史库存流水） |

### 报表索引

| 集合 | 建议索引名称 | 依次添加的字段 |
| --- | --- | --- |
| `orders` | `idx_report_shop_created_id` | `shopId`、`createdAt`、`_id` |
| `orders` | `idx_report_shop_status_voided_id` | `shopId`、`status`、`voidedAt`、`_id` |
| `payment_events` | `idx_report_payment_shop_created_id` | `shopId`、`createdAt`、`_id` |
| `payment_events` | `idx_report_payment_shop_epoch_created` | `shopId`、`businessEpoch`、`createdAt` |
| `stock_outbox` | `idx_report_stock_shop_created_id` | `shopId`、`createdAt`、`_id` |
| `report_changes` | `idx_report_change_shop_day_at` | `shopId`、`day`、`changedAt` |
| `report_days` | `idx_report_day_shop_epoch_day_id` | `shopId`、`businessEpoch`、`day`、`_id` |
| `products` | `idx_report_products_shop_id` | `shopId`、`_id` |
| `stock_snap` | `idx_report_stock_snap_shop_id` | `shopId`、`_id` |
| `orders` | `idx_report_credit_shop_status_pay_settled` | `shopId`、`status`、`payMethod`、`settled` |

## 上传和验收

1. 将 `report` 的云函数超时设为 15 秒。赊账加密需要一把随机生成的 32 字节密钥，以 64 位十六进制字符串保存到 `checkout` 和 `sync` 两个函数的同名环境变量 `CREDIT_DATA_KEY`。密钥由部署者自行保管。
2. 在微信开发者工具中将 `report`、`shop`、`sync` 和 `checkout` 分别上传并部署到同一环境，选择云端安装依赖。
3. 在 `app_config` 中建立文档 `report_coverage`。按已确认开始完整记录实收与库存事件的北京时间自然日，分别设置数字类型的 `receiptsFrom` 和 `inventoryFrom`，值使用当天零点的 Unix 毫秒时间戳。
4. 编译并用测试账号建立摊位和邀请成员。验证两台设备同时购买最后一件商品、撤单回补、店员订单范围和报表统计。
5. 若启用团队共享收款码，检查云存储规则和共享配置。店主共享文件用于所属摊位团队，个人收款码保存在本机。

旧数据迁移及真实经营环境上线前，应先备份并在测试环境完成验收。
