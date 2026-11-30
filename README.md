# 拾简

拾简是思源笔记的私人微信收集箱。一个公众号即可使用；内容可以保存为普通思源原生笔记，也可以联动留晖。两款插件互不强制依赖。

接收服务不持有思源管理员 Token。公众号凭据只配置在你自己的接收服务中；没有公共中转，不调用收费识别 API。文字与附件保存后，思源原文是正式内容。

## 两条独立接入路径

| 路径 | 接收与暂存 | 能力与限制 |
| --- | --- | --- |
| 自建服务器 | 微信直接推送到自己的 Docker 接收服务；SQLite 和私有附件目录可靠暂存 | 支持微信实际提供的文字、链接、图片和可下载媒体；可选服务器 CPU 离线语音转写，最长 60 秒 |
| CloudBase 免费体验 | 微信直接推送到自己的 CloudBase 函数；PG 和私有存储暂存 | 文字、链接及分阶段小图处理；单图最多 512KiB、私有对象总预算 8MiB；不承诺语音、视频或普通文件支持 |

两条路径是独立的接收端。选择和切换插件连接不会自动迁移公众号回调、身份绑定或消息；不将 CloudBase 队列交给服务器代处理，也不默认对同一个公众号双重投递。

软件免费。自建服务器、域名等实际费用由使用者承担；CloudBase 的免费资格、有效期、额度和默认域名用途以官方控制台为准，不保证永久免费。

## 安装与使用

1. 从本仓库正式 Release 下载 `package.zip`，在思源中本地安装并启用，或在集市上架后通过集市安装。最低版本和支持的前端见插件清单。
2. 选择一条接入路径，先完成自己的服务部署和公众号回调验证。[自建服务器教程](docs/selfhost.md) · [CloudBase 教程](docs/cloudbase.md)
3. 在拾简设置中填入自己的 HTTPS 接收服务地址和插件访问密钥，核验并绑定当前思源工作空间。
4. 每个公众号单独生成一次性绑定码，由本人微信发送给该公众号。只收取已绑定身份的消息。
5. 先发送一条文字并人工保存；确认原文正确后，再为该公众号选择固定目的地并启用自动保存。[留晖联动](docs/liuhui.md)

思源退出或电脑关机时，独立接收服务仍可暂存消息；自动写入思源需要思源运行、插件启用并能连接接收服务。微信临时素材具有有效期，应及时取回，不能把尚未完整收到的附件当成唯一备份。

已保存消息与原生记录独立保留。删除原文不会自动撤销云端历史或重建原文；刷新后可显示原文缺失状态。卸载插件不删除已保存的思源原文。

## 本地构建与测试

需要 Node.js 24；接收服务使用 Python 3.12。以下命令只检查源码和合成样本，不连接真实公众号。

```sh
npm --prefix plugin ci --ignore-scripts
npm --prefix plugin run format:check
npm --prefix plugin run check
npm --prefix plugin test
npm --prefix plugin run build
```

插件包生成于 `plugin/artifacts/package.zip`。该包只含前端代码、清单、说明、图标、语言文件和许可，不含服务器、模型或任何用户配置。

```sh
python3.12 -m venv receiver/.venv
receiver/.venv/bin/python -m pip install --require-hashes -r receiver/requirements.lock
(cd receiver && .venv/bin/python -m pytest -q)
npm --prefix cloudbase ci --ignore-scripts
npm --prefix cloudbase run check
npm --prefix cloudbase test
```

原生内核与 PG 集成用例默认跳过。不要将测试开关指向真实工作空间或生产数据库。普通检查通过不等于已完成某个使用者的公众号真实试收；最终发布验证范围见 Release 说明。

## 隐私与许可

不要提交 AppSecret、回调 Token、AESKey、插件或管理员密钥、个人录音、接收数据库或思源工作空间。示例配置中的占位值必须由部署者在私下替换。

源代码使用 [MIT](LICENSE)，第三方声明见 [插件声明](plugin/THIRD_PARTY_NOTICES.md)、[接收端声明](receiver/THIRD_PARTY_LICENSES.md) 和 [云端声明](cloudbase/THIRD_PARTY_NOTICES.md)。离线模型另受 FunASR Model License 1.1 约束，不随安装包分发。[离线转写与模型许可](receiver/ASR.md)
