# NRadio C8-660 · OpenWrt 25.12.7

面向 MT7981B、512 MiB SPI-NAND、原厂 U-Boot 和单 UBI 布局。基于 [OpenWrt v25.12.7](https://github.com/openwrt/openwrt/tree/v25.12.7)（9b2171e9c4934faed2e074f9075c26686b55b505），板级适配源自 [issaccv 的 PR #26788](https://github.com/openwrt/openwrt/pull/26788)。移远 RM520N 与 RM500U 的功能取决于 USB 模式和基带版本。

## 先核对布局

同名设备存在不同分区。**512 MiB 是闪存总容量，不能据此选择升级包。** 两种布局的 UBI 都从 0x580000 开始。请在现有系统上检查板名以及 UBI 的实际起点和长度。

| 构建目标 | 板名 | UBI 长度 | 发布范围 |
| --- | --- | ---: | --- |
| nradio_c8-660 | nradio,c8-660 | 0x1da80000（497549312 字节） | 本次默认大分区版 |
| nradio_c8-660-64m | nradio,c8-660-64m | 0x04000000（67108864 字节） | 仅保留源码支持，禁止混刷 |

```sh
cat /tmp/sysinfo/board_name
cat /proc/mtd
mtd=$(cat /sys/class/ubi/ubi0/mtd_num)
cat "/sys/class/mtd/mtd$mtd/offset" "/sys/class/mtd/mtd$mtd/size"
```

仅供已经运行兼容 OpenWrt 的设备升级。原厂首装、双 UBI、存在 ubi_oem 或 app_data、布局不明时请勿刷写。升级前备份配置、基带参数、订阅和可回退的旧固件。先在电脑核对 SHA256SUMS，再上传至路由器 /tmp，运行 `sysupgrade -T /tmp/镜像文件名.bin`。通过后可用 LuCI 升级。不要跳过型号或分区检查，不要恢复旧内核模块。

公开版不含 NetGuard。保留配置也不会自动恢复被移除的插件。依赖防泄漏的客户端请在升级前断网，核对出口和防护策略后再联网。镜像不含任何用户订阅、代理核心、基带文件、Bootloader 或个人备份。

## 从源码构建

使用 Linux 本地文件系统、普通用户和 OpenWrt 构建依赖。镜像检查还需要 Python 3.11+、device-tree-compiler 和 squashfs-tools。默认编译大分区版，软件源使用官方发布版本锁定的提交。

```sh
git clone --branch c8-660-25.12.7 --single-branch https://github.com/patrickleehua/openwrt.git
cd openwrt
./scripts/feeds update -a
JOBS=6 sh contrib/c8-660/build.sh
sh contrib/c8-660/collect.sh /tmp/c8-660-25.12.7
```

输出中的 sysupgrade.bin 供常规升级使用。initramfs 仅用于临时引导。若自行编译旧布局，请单独设置环境变量 `C8_PROFILE=nradio_c8-660-64m` 并使用独立输出目录。

## 包含的功能

大分区版保留 R36 的蜂窝管理、短信、TTL、NAS QoS、优网、摆放向导、网页终端、Aurora 主题和内存优化。首次配置默认启用原生 zram-swap，逻辑上限 128 MiB，LZ4 压缩，swappiness 为 60，无闪存回写。设置已有自定义值时请升级后复核。内存紧张时自研测速和无线扫描会暂缓。

基础配置包含中文 LuCI、QMI、短信、板级蜂窝服务和完整 wpad。启用无线后，支持 WPS 的加密模式可通过 LuCI 勾选按键配对。四个 LAN 的物理标识中，lan4 支持 2.5G，独立 eth1 作 WAN。上游板级补丁从 bdinfo 偏移 9 读取 MAC，WAN 和双频 WLAN 使用基址加 1、2、3。实机网口协商、无线校准与 MAC 应在安装前后逐一核对。

可选扩展通过构建参数选择。例如 `sh contrib/c8-660/build.sh storage` 增加 ext4、块设备和 SMB 共享，`docker` 增加 dockerd 和 LuCI 管理。OpenClash（第三方项目）默认预装。`build.sh` 会把 `https://github.com/vernesong/OpenClash.git` 克隆到 `package/openclash`，并检出固定提交 `e553e82e01c697aefbe1555261a503f425e00ccd`（0.48.002），同时把 `dnsmasq` 换成 `dnsmasq-full`，并加入 firewall4 透明代理所需的 `kmod-nft-tproxy` 和 `kmod-nft-socket`，加入 OpenClash 的 Lua 界面所需的 `luci-compat`，并关闭 ruby 的 YJIT（否则要编译整套 Rust 宿主工具链）。构建时设 `C8_OPENCLASH=0` 可以不装。固件不包含代理核心：首次使用时在 OpenClash 界面下载或上传核心（arm64），再按界面配置订阅。核心和配置位于 `/etc/openclash`，写入频率由 OpenClash 自身决定。选装组合独立于基础版验收。

## 镜像和备份

### 复用蜂窝管理界面

`luci-lib-cellular-ui` 提供独立的 LuCI 展示组件。应用通过 `'require cellular.ui-kit as Kit';` 加载，调用 `Kit.styles()` 引入样式，在 `Kit.panel()` 内组合状态卡片、指标网格和操作按钮。组件样式限定在面板内，并读取当前 LuCI 主题的变量。

C8 专用的 `c8cell.dashboard` 模块负责状态格式化和 `c8.cellular` RPC。迁移到其他设备时，由该设备的应用声明自己的 RPC、ACL 和状态适配，复用通用组件渲染。重新拨号采用后台任务，链路重新启动并取得 IPv4 或 IPv6 地址后才显示成功，页面列出实际恢复的地址族。

默认镜像从固定的 Aurora 1.4.0 源码构建全站主题，并保留 Bootstrap。在首次注册 Aurora 时，使用默认 Bootstrap 的设备切换到 Aurora，已有其他主题偏好的设备保留原选择。之后可在「系统 → 系统 → 语言和界面」切换。

「蜂窝 → AT 终端」提供移远模块版本、注册、信号、承载和小区的只读诊断。可点击快捷命令，按 Enter 发送，用方向键或会话历史复用命令。RPC 按精确命令清单验证，在现有串口锁下执行。拨号期间暂停查询。终端历史随页面会话结束清除。

### 蜂窝 IPv6 出站兼容

在 LuCI 的「蜂窝 → 适配设置 → 蜂窝 IPv6」中可以开启 NAT66，首次安装默认关闭。系统从已确认的移远 QMI 接口读取可用的 IPv6 地址、源地址路由及前缀。使用当前运营商源地址前缀的 LAN 流量保留原生 IPv6；使用历史前缀或本地唯一地址（ULA）的流量通过此接口访问公网时，可以共享蜂窝 IPv6 地址。页面显示开关状态、蜂窝出口和等待原因。外网主动连接 LAN 设备还需运营商提供可路由前缀，并配置入站防火墙规则。

### 智能优化与摆放向导

「蜂窝 → 智能优化」默认关闭。「只建议」模式采集信号、延迟和丢包，按“小区 × 一周中的小时”学习质量，只记录建议，不改设置。「自动」模式按本地规则或云端策略锁定小区。每次切换先试运行：90 秒内没有数据，或 15 分钟评估不达标，就回退原配置，该小区冷却 6 小时。另有兜底保护：锁定状态下无数据超过 60 秒即解锁；连续 10 分钟无数据时重启模组，每小时最多一次。切换受最短停留时间、每小时 2 次、每天 8 次和空闲流量门槛限制。在「网络锁定」页手动修改锁定后，自动优化暂停 24 小时。

设备上的判断模型（即规划中的“小模型”）是一个 8 个参数的在线贝叶斯回归，用 SINR、RSRP、RSRQ、时段（正弦/余弦）、是否周末和断网率预测链路质量。模型每个决策周期用实测质量更新一次，并带遗忘因子，能跟上运营商对基站的调整。每个预测都带不确定度，没有历史数据的小区也能根据信号给出“比当前更好的概率”：概率达到 80% 时，连续 3 次确认后才切换。自动模式下，模型累计 50 个样本后，可用 Thompson 采样每天最多安排一次探索，探索同样走试运行，变差自动回退。模型参数随统计表每 24 小时写一次闪存。“数据与分析”页展示每次决策的指标、各候选小区的历史和模型预测、门槛与结论，以及与模型或中转的每次交互（发送的状态、返回的策略和模型原文）。

无线信道优化单独开关，默认关闭，跟随上面的工作模式：“只建议”只记录建议，“自动”才切换。
- **扫描**：每 30 分钟用 `iwinfo scan` 扫描周边 AP，驱动提供数据时再读取 `iw survey` 的信道繁忙度。
- **评分**：按信号强度和频谱重叠程度给候选信道打干扰分。2.4G 只在 1/6/11 中选；5G 按当前带宽整块评估，默认避开 DFS 信道。
- **切换**：干扰分降低 30% 以上才切换，同一射频每 6 小时最多一次、每天最多 2 次。切换用 hostapd 的信道切换通告（CSA）完成，终端不断线，也不改写 `/etc/config/wireless`；重启后恢复原配置的信道或自动选择，再重新评估。

采样、日志和策略只保存在 `/var/run/c8-cellular`。统计表每 24 小时写一次 `/etc/c8-cellular/opt-stats.json`，正常停止或升级时再写一次，内容未变则跳过。流量账本 `usage.json` 和通知队列 `events.json` 也改为同样的写入频率，突然断电最多少记一天的数据。链路稳定时，蜂窝监控每 60 秒采集一次（UCI `c8cell.main.stable_seconds`，可设 10~300）；拨号、切换、信号突变或优化器试运行期间，恢复为每 10 秒一次。

云端决策为可选项，有两种接法：
- 「直连模型」：路由器直接调用模型服务，支持 Anthropic Messages、OpenAI Responses 和 OpenAI Chat Completions 三种协议。页面上有常见提供商的预设，可以拉取模型列表、测试连接。API Key 只写入 `/etc/c8-cellular/optimizer.json`，页面读不回。模型地址须为 HTTPS，局域网内的服务可以用 HTTP。
- 「自建中转」：路由器只与自建的 HTTPS 中转通信，协议见 [netopt-relay.md](netopt-relay.md)。

小区以加盐哈希代号上报，不上传 IMSI、ICCID、IMEI 和短信。模型或中转不可达时，设备沿用未过期的策略；策略过期后改用本地规则。主动测速需要填写下载地址，单次限时 3 秒、最多 30 MiB，并受每日额度和套餐剩余流量限制。

「蜂窝 → 摆放向导」在手机上运行，最长 10 分钟，期间每秒采样 2~3 次。实时信号表的分数为 0.6 × SINR + 0.4 × RSRP，可开启提示音。旋转扫描时，把手机平放在 CPE 上，一起慢慢转 1~2 圈，用一次谐波拟合最佳朝向。读取手机方向需要 HTTPS；没有方向数据时，按匀速换算角度。点位对比取静置 10 秒的中位数，与最佳点的差值超过波动范围才判为更好。
