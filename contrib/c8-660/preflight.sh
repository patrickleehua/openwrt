#!/bin/sh
# Read-only preflight for the running stock system, via SSH.
set -eu
profile=${1:-nradio_c8-660}
case "$profile" in
nradio_c8-660-64m) ubi_bytes=67108864 ;;
nradio_c8-660) ubi_bytes=497549312 ;;
*) echo "未知的 C8-660 镜像型号 $profile" >&2; exit 1 ;;
esac
cat /proc/mtd
layout=$(awk -F '"' '/^mtd/ {print $2}' /proc/mtd)
for extra in ubi_oem app_data; do
	if echo "$layout" | grep -qx "$extra"; then
		echo "检测到不兼容的分区 $extra" >&2
		exit 1
	fi
done
for spec in BL2:0:1048576 u-boot-env:1048576:524288 factory:1572864:1572864 bdinfo:3145728:524288 FIP:3670016:2097152 "ubi:5767168:$ubi_bytes"; do
	name=${spec%%:*}
	range=${spec#*:}
	offset=${range%:*}
	size=${range#*:}
	idx=$(awk -F '"' -v name="$name" '$2==name {split($1, a, ":");print a[1]}' /proc/mtd)
	path="/sys/class/mtd/$idx"
	if [ -z "$idx" ] || [ "$(cat "$path/size")" != "$size" ] ||
	   [ "$(cat "$path/offset")" != "$offset" ]; then
		echo "无法确认 $name 的起点或容量" >&2
		exit 1
	fi
done
if [ "$(cat /sys/class/ubi/ubi0/mtd_num)" != "${idx#mtd}" ]; then
	echo "ubi0 未挂接到已核对的 ubi 分区" >&2
	exit 1
fi
printf '%s\n' "分区名称、起点、容量及 ubi0 对应关系符合 $profile。"
