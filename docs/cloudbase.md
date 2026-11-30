# CloudBase 免费体验接入

本路径适合没有自建服务器、符合免费体验资格的个人用户。微信直接推送到你自己的 CloudBase 环境；不需要另一台服务器代处理，也不与自建路径共用队列。

支持范围为文字、链接及分阶段小图。单图上限 512KiB、私有对象总预算 8MiB；语音、视频和普通文件不作可用性承诺。链接仅保存微信提供的信息，不抓取文章全文。

## 先核实免费条件

在 [CloudBase 官方控制台](https://tcb.cloud.tencent.com/) 查看已有环境或创建自己的免费体验环境。确认套餐是真正的免费体验版，按量和自动续费均关闭。额度、到期时间和领取资格以控制台为准；如果无法获得免费环境，应停止，不转为付费方案。

[官方计费说明](https://cloud.tencent.com/document/product/876/127357) · [创建环境](https://docs.cloudbase.net/quick-start/create-env) · [HTTP 访问](https://docs.cloudbase.net/service/access-cloud-function)

本适配使用 PG、私有存储和 256MB/3秒 HTTP 函数，不在函数临时目录保存 SQLite。默认 HTTPS 域名用途和限制以 [官方说明](https://docs.cloudbase.net/service/alias) 为准，不承诺永久免费生产入口。

## 工具与配置

需要 Node.js、Python3 和腾讯云官方 CLI 认证。在仓库根执行：

```sh
npm --prefix cloudbase ci --ignore-scripts
npm exec --yes --package @cloudbase/cli@3.9.5 -- tcb login
```

`PRIVATE` 和 `STAGE` 必须位于源码、Git 和共享目录之外。先用自己的环境 ID 和绝对目录初始化：

```sh
node cloudbase/scripts/prepare.mjs --env "YOUR_ENV_ID" --private-dir "/absolute/path/to/private" --stage-dir "/absolute/path/to/stage" --init
```

私下编辑 PRIVATE 中的 `config.private.json`，加入自己的公众号；字段参考 [示例配置](../cloudbase/config.example.json)。`source_id` 创建后保持稳定；Token、AESKey 和管理员/插件密钥分开使用。初次初始化不会自动添加公众号。

再次准备时不带 `--init`；它不会自动更改微信正式回调：

```sh
node cloudbase/scripts/prepare.mjs --env "YOUR_ENV_ID" --private-dir "/absolute/path/to/private" --stage-dir "/absolute/path/to/stage"
```

仅对你明确选定的**新环境**首次应用完整结构；不得对其他业务或未知数据库运行：

```sh
python3 cloudbase/scripts/deploy.py --env "YOUR_ENV_ID" --private-dir "/absolute/path/to/private" --stage-dir "/absolute/path/to/stage" --apply-schema
```

已有拾简环境升级应先核对当前结构和备份边界，选择明确的单个迁移并加 `--update`；不要把首次建库命令当升级命令。部署脚本会拒绝非免费、按量开启或自动续费开启的环境。

## 公众号与绑定

先确认是否已有回调、运营服务、自动回复或菜单。保留原配置，不覆盖未确认的业务；一个公众号即可使用。

在微信后台填写自己函数的 HTTPS 默认域名加 `/wechat/callback/你的source_id`，Token/AESKey 与私有配置保持一致，选择安全模式和 XML。完成官方验证后，在拾简设置中填写自己的函数 HTTPS 服务地址和插件密钥，核验并认领当前工作空间，再由本人微信发送一次性绑定码。

文字和小图不需要把思源管理员 Token 或长期腾讯云 API 密钥交给服务或作者。回调验证成功也不代表保存成功；先试发一条真实文字，确认云端收到、思源原生保存回读和云端回执。

## 可选小图与资源点

私有存储默认不开放匿名读取。首次启用前执行现有准备工具：

```sh
python3 cloudbase/scripts/prepare-storage.py --env "YOUR_ENV_ID" --private-dir "/absolute/path/to/private"
```

核实桶私有后，私下将 `image_media_enabled` 设为 `true`，重新 prepare，再使用 `deploy.py --update` 更新函数。该开关不改变公众号回调。小图由插件正常同步分阶段取回，不在微信回调中执行耗时下载。

已保存文字可以通过明确维护操作清理；图片对象没有自动清理，预算用尽即停止新图准备。微信图片地址可能失效，不能依赖长期未处理的链接保存唯一原件。

在腾讯云官方用量与费用页面查看自己的实际资源点、到期和账单，不把他人的消耗当个人成本。没有自动规则时插件不空轮询；不要为加速设置高频请求或启用按量付费。
