# 摆摊收银台

> **只适用于微信小程序。** 使用微信开发者工具导入源码。
>
> **多人模式需自行开通并配置腾讯云的微信小程序云开发服务（CloudBase）。** 长期正式使用需自行购买云开发套餐并承担费用。符合平台条件时可先用免费体验环境测试，套餐和价格见[腾讯云云开发定价](https://buy.cloud.tencent.com/price/tcb)。
>
> **单人模式可离线使用，无需购买云服务。**

摆摊收银台面向市集和临时摊位，支持单人离线收银、多人共享库存、经营账本和采购测算。本版开发已完成，当前发布为 **正式版v0.9.5**。

- **收银和仓库**　支持现金找零、扫码收款记账、赠送、赊账、入库、盘点与成本重估。
- **多人协作**　店长可以为店员分配权限。微信或支付宝亮码前由云端预留库存，收银员核对到账后确认。
- **经营分析**　按日期查看成交、实收、成本和毛利，多人版店长可导出汇总 CSV。
- **采购测算**　在本机比较供应商报价、预算、单件成本与预计利润。

## 界面演示

| 收银 | 经营总览 | 经营趋势与分类销售 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/cashier.jpg" width="220" alt="收银"> | <img src="docs/screenshots/ledger-overview.jpg" width="220" alt="经营总览"> | <img src="docs/screenshots/ledger-trends.jpg" width="220" alt="经营趋势与分类销售"> |

| 库存与成本分析 | 仓库 | 我的 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/ledger-stock-cost.jpg" width="220" alt="库存与成本分析"> | <img src="docs/screenshots/warehouse.jpg" width="220" alt="仓库"> | <img src="docs/screenshots/profile.jpg" width="220" alt="我的"> |

## 本地运行

1. 在 GitHub 下载源码 ZIP 并解压，或克隆本仓库。
2. 打开微信开发者工具，选择「导入项目」，选中包含 `app.json` 和 `project.config.json` 的目录。
3. 在导入界面选择自己的微信小程序 AppID，也可在 `project.config.json` 中替换示例值 `touristappid`。
4. 编译后使用单人版。需要多人版时，按[云开发配置指南](cloudfunctions/DEPLOYMENT.md)配置自己的环境。

## 技术与测试

应用使用原生 WXML、WXSS、JavaScript 和微信云开发 CloudBase。前端在 `pages/` 和 `components/`，通用逻辑在 `core/`，云函数在 `cloudfunctions/`。关于金额计算、库存并发和报表口径的详细说明见[技术报告](摆摊收银台-技术报告.md)。

在项目根目录运行本地自动化测试。

```bash
node tests/run.js
```

多人版需要在自己的云环境完成部署，并验证并发、弱网和真机收银流程。扫码款项由收银员在实际收款渠道核对后确认。

## 开源许可

本项目采用 [MIT 许可证](LICENSE)。
