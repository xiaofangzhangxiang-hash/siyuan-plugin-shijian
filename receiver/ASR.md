# 自建服务器离线转写

这是自建 Docker 接收端的可选能力，与 CloudBase 无关。默认关闭，最长 60 秒；使用本机 CPU，不调用在线模型或收费识别 API。

固定复用 SenseVoiceSmall int8 ONNX 2024-07-17 与 sherpa-onnx/core 2.0.3，FFmpeg 由镜像内发行版提供。模型不属于 MIT/Apache 软件许可；权重遵循 [FunASR Model License 1.1](models/MODEL-LICENSE.txt)，sherpa-onnx 的 Apache-2.0 声明见 [运行时许可](models/SHERPA-LICENSE.txt)。

模型不在插件包或服务器数据备份内。[固定清单](models/model-manifest.json) 提供官方来源、压缩包及文件 SHA256。由部署者下载、校验并解压到独立受控目录，其中包含 `model.int8.onnx`、`tokens.txt`、清单和许可；通过只读卷挂载到 `/models/sensevoice-small-int8`。不要上传个人语音到模型下载站点。

私下将接收端配置 `transcription_enabled` 设为 `true`，模型目录设为 `/models/sensevoice-small-int8`。在仓库根设置模型路径后构建：

```sh
export SHIJIAN_MODEL_DIR=/absolute/path/to/verified-model
cd receiver
docker compose -f compose.yaml -f compose.asr.yaml build
docker compose -f compose.yaml -f compose.asr.yaml up -d
```

容器上限为 1 CPU、1.5GiB 内存且不增加 swap。原回调只可靠暂存；单任务按需启动离线识别，结束后释放模型。先检查设备余量，不把基础 256MB 镜像用于转写。

原音频校验 SHA 后作为本地输入；兼容播放副本与识别文字保留，不能用识别文字替代原件。FFmpeg/FFprobe 限制为本地文件协议，子进程不继承公众号凭据。运行时间上限 120 秒；任何错误只保存安全错误码，不记录凭据、原音或带 Token 的请求地址。

初次处理完成前不收录；转写失败仍保留已下载原音频。已有原生保存意图后，重转写不能替换冻结正文和附件。后到文字通过原来源、原保存位置和原文快照核对后补到同一记录；原文删改或移动后停止，不重建记录。

识别准确率受语言和音质影响。普通话、粤语与其他语言均应以自己的录音人工复核，不承诺逐字准确。部署和备份步骤见 [自建教程](../docs/selfhost.md)。
