# 接收协议 v1

服务版本0.2.0，协议版本1，SQLite schema2；旧部署默认关闭转写。机器契约见 openapi.json；它由同版本应用的Pydantic输入/输出模型生成。接收服务只暂存，永远不接收思源管理员Token或主动写思源。

所有 `/v1` 都要求 `Authorization: Bearer <client_token>`，绑定操作另要求 `admin_token`（只在发起绑定/解绑时使用）。`GET /v1/info` 和初次 `POST /v1/workspace/claim` 之外还要求 `X-Workspace-ID` 与服务已持久化workspaceId一致；其他工作空间403。强随机工作空间身份保存在插件配置，不能把设备ID当成工作空间ID。首次连接需用户明确确认。服务一实例只绑定一工作空间；切换不能通过普通客户端接口完成。

|操作|请求与结果|
|---|---|
|GET /v1/info|协议、实例、绑定工作空间和公众号公开状态，以及authRole=client/admin供插件拒绝误存管理密钥；不包含OpenID、AppSecret、Token或AESKey|
|POST /v1/workspace/claim|`{workspaceId,confirm:true}`；返回完整Info。相同幂等，其他工作空间409|
|POST /v1/accounts/{sourceId}/binding|admin认证与workspace；`{action:"create"}`返回一次性128bit码与5分钟失效时间；`{action:"revoke"}`立即解绑。每号8次错误后码失效，每分钟最多生成/撤销6次；只把完整SJ-加32位大写十六进制识别为控制码，普通SJ-开头正文照常接收|
|GET /v1/messages|status=all/pending/saved/failed/ignored；source、q；cursor是上一页nextCursor字符串；limit默认50最多100。返回items,total,nextCursor，nextCursor最后一页为空或null；读取不消费|
|GET /v1/messages/{id}|取得单条当前消息（含operation/receipt）|
|POST /v1/messages/{id}/claim|`{operationId,recordId,target:{destination:"native"或"liuhui",...},owner}`；返回完整Message；所有者活跃租约冲突409。续领保留首次id/recordId/target，换设备只递增generation|
|POST /v1/messages/{id}/ack|`{operationId,recordId,destination,owner,generation,recovered?:false}`。只有客户端核验原生正文身份及必要附件后才能调用；服务无思源权限，不能自己验证原生内容。结果是Receipt。同结果重放幂等|
|POST /v1/messages/{id}/failure|`{operationId,owner,generation,error}`；error只允许save_failed/unknown_result/attachment_failed/destination_unavailable，不收正文诊断或凭据；冻结操作不清除|
|POST /v1/messages/{id}/ignore|无operation的未保存消息才可忽略；不会删除笔记|
|POST /v1/messages/{id}/retry|失败/忽略恢复待处理，重置失败媒体下载次数，冻结操作不变；已保存拒绝|
|POST /v1/messages/{id}/copy|仅已saved且暂存正文尚在；`{confirm:true,copyId}`新建明确副本消息。相同copyId幂等，媒体共享原有不可变资源，不重复下载，受暂存配额限制|
|GET /v1/media/{id}|仅当前工作空间，ready且内容SHA256核验后返回附件；X-Content-SHA256和metadata.sha256一致；不接受外部下载URL|

原始微信MsgId以字符串保存，唯一约束是(source_id,message_id)，不是正文hash；服务instanceId随SQLite持久化，迁移应同时迁移DB和媒体，保留source_id。服务初次预留recordId不是业务sourceKey；若原生范围内已找到同来源记录，客户端可以在核验后提交recovered:true及实际recordId，回执同时保留plannedRecordId和实际recordId。默认规则变化不改变已领取target。服务claim事务与租约不能构成跨设备思源内核原子事务；推荐同一工作空间一个活动写入端，极窄同时写入窗口不可承诺全局exactly-once。

默认租约120秒；客户端可同owner再次claim续约。换owner后旧generation的确认/失败拒绝。HTTP超时或确认丢失先读取消息、按原operation原生ID核验，不重新生成ID或改目的地。媒体有未ready项时claim/ack均拒绝。服务错误JSON含稳定error字段；参数422不回显原始输入。暂时错误保留内容，客户端有界退避，不盲目重做原生写入。

微信回调独立路径 `/wechat/callback/{source_id}`。模式由服务配置决定，安全模式不降级。SDK校验签名/AES/AppID后，应用再核对原始接收方ID和分号OpenID；未授权正文及媒体不入SQLite。普通回调先事务持久化消息及媒体任务再返回success；success仅代表暂存。单后台worker固定HTTPS微信API，不读取消息PicUrl/Url；媒体超时/失败有界重试3次，失败保留不完整状态。视频接口如返回JSON video_url，本版不跟该URL，保留失败并明确待处理，不能宣传视频已完整支持。

已确认暂存正文/附件默认7天后可由显式cleanup清理；未处理/失败/忽略不因阅读或清理删除；轻量来源身份和回执永久保留防迟到重推。日常没有新增定时服务；清理由管理员显式执行。备份使用SQLite在线backup API与不可变附件。进程内锁只协调同进程，CLI与运行服务不是全局锁；备份期间不要同时执行cleanup或restore，最稳妥停接收服务后备份。恢复只允许新目录，核对数据库完整性及所有ready附件hash、拒绝符号链接；凭据配置另行受控保管。

CORS保留allowed_origins精确列表，该字段拒绝*、null、非HTTP(S)、带凭据/路径/查询/片段或尾斜线的非origin输入；新增allow_loopback_origins配置，省略时默认false，CLI新配置与示例显式设为true，适配思源桌面每次启动变化的本机端口。启用时仅额外允许完整匹配http(s)://127.0.0.1、localhost或[::1]及可选1–5位端口的origin；不允许null、相似后缀域名、局域网任意IP或公网通配。CORS允许浏览器发起本机页面请求，不授予访问权：client/admin密钥、工作空间匹配和绑定权限检查全部保留；不会因此允许任意外网页面。生产必须由用户HTTPS反向代理保护传输，私有配置600，数据目录700/DB600。镜像无root、单worker、只读rootfs、无Linux capabilities。文件系统权限不等同磁盘加密，NAS/主机应使用其已有磁盘加密及受控备份。日志关闭访问记录，不打印XML、OpenID、绑定码或微信请求URL。


## 0.2.0 Docker增量：后台音频与离线转写

不改变CloudBase接口或部署。info顶层backend=docker；capabilities包含maxMediaBytes/imageMaxBytes（配置默认20MiB）、mediaBudgetBytes（默认1GiB）、messageTypes、mediaPrepare=false/mediaDownload=true/mediaProcessing=background、voiceDownload=true、videoDownload=true/videoDownloadMode=direct-only、cleanupEnabled=true/cleanupMode=explicit-saved-media、transcription（默认false）、transcriptionUpdates=true、transcriptionEngine与transcriptionMaxSeconds（≤60）。这些是实现能力，账号mediaPermission不因此变成已核验可用；video_url仍明确失败。

voice消息新增可选transcription对象：status=disabled/queued/running/ready/failed，version整数；inputSha256对应role=original录音；成功text、失败errorCode、retryable、metrics可选；播放副本发布失败可附playbackErrorCode。Attachment新增role=original/playback、errorCode/retryable/providerCode（官方数字错误码，不存errmsg）。原录音保留，播放副本只是派生附件。未升级消费者可继续使用原有fields。

初次转写queued/running时claim409；ready结果在operation创建前写payload.text（客户端不能重复拼接同一转写），失败终结且所有附件完整时可收录录音。operation.contentVersion标记已纳入该次正文的转写版本或0。任何已有operation的消息，后续转写不改变payload.text或附件集合；不清operation/receipt，不重新分配原生记录。

| 增量操作 | 契约 |
| --- | --- |
| POST /v1/messages/{id}/transcription/retry | `{retryId,expectedVersion}`；retryId为16–128位英数字下划线/连字符，常规UUID可用；expectedVersion严格非负int。相同retryId幂等，版本失配/正在处理409，ASR关闭409。支持已saved；仅输入原件ready且SHA有效时排队，独立于媒体retry。 |
| GET /v1/transcription/updates | cursor为非负seq数字，默认0；limit默认50、最多100。返回`{items,total,nextCursor:string或null}`，只列pending且读取不消费。 |
| POST /v1/transcription/updates/{updateId}/claim | `{owner}`，owner同16–128位身份正则。返回计划和owner/generation/leaseUntil（UNIX秒）。120秒租约；活跃其他owner409，换代拒旧确认；同owner活跃续租不换代。 |
| POST /v1/transcription/updates/{updateId}/ack | `{owner,generation,result:'applied'或'blocked',reason?}`；blocked必须record_missing/user_modified/scope_changed之一，applied不得reason。重复同结果幂等；不能从blocked再改applied。 |

补写计划包括updateId（确定64hex）、messageRecordId（服务队列id）、recordId（已保存回执的原生实际id）、sourceId/messageId、原冻结target/scope、version/inputSha256/text/status。必须同client认证和X-Workspace-ID。服务器没有思源权限，计划不等于已经修改原生正文；客户端核对本机保存快照、原件SHA、来源、目标范围及用户编辑后才安全追加同一条记录，原文缺失/变更时blocked，不创建替代记录。结果在初次未知写入期间到达，必须等原ack提供实际recordId后才产生补写计划。

转写使用SQLite独立租约和后台单并发进程，不在回调、SQL事务或事件循环运行识别。按需加载固定离线模型、120秒超时、1线程、≤60秒；进程不继承公众号凭据，失败保留原件。安全错误包括credentials_missing/credentials_invalid、ip_not_allowed、permission_denied、token_invalid/token_expired、media_unavailable（不能仅凭此断言过期）、unsupported_media_format、video_url_not_supported；转写另区分model_missing/model_hash_mismatch、decoder_failed、duration_exceeded、asr_timeout、empty_audio、invalid_runner_output、storage_full等。临时错误有界退避，永久限制需要配置或权限处理，未取得附件不可能确认完整收录。

schema1→2逐级事务迁移，保留所有身份/回执；中断回滚，旧程序拒绝schema2。SQLite备份包含任务与补写回执，ready原件/播放副本统一复制校验；模型大文件不随每份数据备份，独立只读manifest及许可见ASR.md。未终结/失败待重试转写或pending补写保护原件不被cleanup删除。
