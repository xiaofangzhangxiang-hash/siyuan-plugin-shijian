# 自建服务器接入

本路径由微信直接推送到你自己的接收服务，独立于 CloudBase。使用已有服务器、NAS 或其他可稳定运行 Docker 的设备；不要求购买特定供应商的服务。

## 准备信息

准备公众号后台管理权限、AppID、公众号原始 ID、本人微信，以及自己的 HTTPS 入口。先检查已有回调和运营业务：启用开发回调可能影响原自动回复或菜单，不要覆盖未确认的业务。

下载媒体还需要当前 AppSecret、素材接口权限，以及微信 API 认可的实际出口 IP。AppSecret 只放在服务端私有配置；不要发给插件作者。不要为了找回密钥擅自重置它。实际出口 IP 以微信接口反馈或服务器出口查询为准，不能直接假设与 SSH 地址相同。

一个公众号就够用。使用多个公众号时，每号使用独立的稳定 `source_id`、账号身份和本人绑定。

## 生成私有配置

从仓库根安装基础接收端依赖，再运行现有生成器：

```sh
python3.12 -m venv receiver/.venv
receiver/.venv/bin/python -m pip install --require-hashes -r receiver/requirements.lock
(cd receiver && .venv/bin/python -m shijian_receiver.cli init --output config/accounts.json --accounts 1)
```

生成器不打印密钥、不覆盖已有文件。`receiver/config/accounts.json` 是运行时私有文件，不属于源码；检查权限为仅本人可读写。私下填写生成文件中的账号占位值：

- `app_id`：公众号 AppID。
- `recipient_id`：公众号原始 ID，通常以 `gh_` 开头。
- `encoding_aes_key`：公众号后台生成的 43 位 AESKey。
- `app_secret`：需要下载媒体时填写当前有效值。
- `name`：显示名称；不要因改名改变 `source_id`。

回调 Token、插件密钥和管理员密钥已分别生成，不要混用。`data_dir` 保持 `/data` 供容器使用。公众号凭据不进入思源；思源管理员 Token 不进入接收服务。

Linux 主机上，容器使用 UID/GID `10001:10001`。填好配置后，确保该用户可以读取而其他用户不能读取；不要为了启动服务把凭据改成公开可读：

```sh
sudo chown -R 10001:10001 receiver/config
sudo chmod 700 receiver/config
sudo chmod 600 receiver/config/accounts.json
```

后续编辑应由有权维护该文件的管理员执行。其他宿主系统的卷权限规则不同，启动后需确认配置权限检查与媒体写入均通过。

## 启动独立接收服务

```sh
cd receiver
docker compose build
docker compose up -d
```

基础镜像只提供接收和媒体处理。默认只绑定宿主机回环端口 `8787`，应通过自己的反向代理提供 HTTPS；不要直接公开 SQLite、配置目录或 Docker 管理端口。

将自己 HTTPS 域名的根路径代理到该回环服务。先访问自己的 `/healthz` 检查服务就绪，再在微信后台填写：

```text
https://your-domain.example/wechat/callback/你的source_id
```

填写与私有配置一致的 Token 和 AESKey，选择安全模式和 XML，完成官方验证。只有确认原业务影响后才能更换原回调。插件中的服务地址填写 `https://your-domain.example`，不要填回调完整路径。

## 可选离线语音转写

基础服务默认关闭转写。需要时按 [模型说明](../receiver/ASR.md) 下载并核对固定模型，私下将 `transcription_enabled` 设为 `true`，然后显式使用 ASR 镜像：

```sh
export SHIJIAN_MODEL_DIR=/absolute/path/to/verified-model
cd receiver
docker compose -f compose.yaml -f compose.asr.yaml build
docker compose -f compose.yaml -f compose.asr.yaml up -d
```

该路径使用本机 CPU，不调用在线模型。模型与软件许可分别处理；模型不在插件包内，也不在数据备份内。先核实设备可承受 1 CPU、约 1.5GiB 内存限制。

回调只负责可靠暂存，不等待媒体下载或转写。服务后台下载原音频、校验后离线识别并生成兼容播放副本。初次处理完成后，插件才能自动收录；原件缺失时不会记为完整保存。识别失败保留原件和安全错误，可在满足条件后重试。

## 思源与留晖

在拾简新增并核验自己的自建连接，认领当前工作空间；生成本人绑定码，由本人微信发送给该公众号。先试发文字，再发一条短语音，确认原录音、转写文字和播放副本均能打开，随后开启固定的留晖自动规则。详见 [联动教程](liuhui.md)。

自动保存需要思源运行。服务器可以在电脑关机时继续接收和处理；重启思源后再由插件消费。不要为提速改成高频轮询。

## 备份与恢复

运行时配置应单独安全备份。数据备份包含 SQLite、媒体、转写任务与去重回执；模型单独管理。

```sh
cd receiver
docker compose exec receiver python -m shijian_receiver.cli backup --config /config/accounts.json --output /data/backup-new
```

备份目标必须是新的目录。备份期间不要同时执行其他进程的清理任务；导出后将备份移到独立受控位置，避免占用运行暂存空间。通过你的受控备份工具保存该目录和私有配置，避免把它们上传 GitHub。恢复命令只允许写入不存在的新目录，不覆盖运行中的数据：

```sh
python -m shijian_receiver.cli restore --backup /path/to/private-backup --output /path/to/new-restore
```

在隔离环境回读实例、回执和附件校验后再决定切换，不修改数据库版本号伪装回退；不要删除升级后已经保存的合法数据。
