#!/bin/sh
# Run from the prepared v25.12.7 source tree on a Linux filesystem.
set -eu
test "$(cat version)" = r33553-be3d18fc70
cfg=contrib/c8-660/base.config
test -f "$cfg"
profile=${C8_PROFILE:-nradio_c8-660}
case "$profile" in
nradio_c8-660-64m|nradio_c8-660) ;;
*) echo "Unknown C8 profile: $profile" >&2; exit 1 ;;
esac
while read -r type name src; do
	[ "$type" = src-git ] || continue
	ref=${src##*^}
	[ "$(git -C "feeds/$name" rev-parse HEAD)" = "$ref" ] || {
		echo "Expected feed $name at $ref" >&2
		exit 1
	}
done < feeds.conf.default
# OpenClash is preinstalled by default; C8_OPENCLASH=0 builds without it.
OPENCLASH_URL=https://github.com/vernesong/OpenClash.git
OPENCLASH_REF=e553e82e01c697aefbe1555261a503f425e00ccd
if [ "${C8_OPENCLASH:-1}" = 1 ]; then
	case " $* " in *" openclash "*) ;; *) set -- openclash "$@" ;; esac
fi
case " $* " in
*" openclash "*)
	if [ ! -d package/openclash/.git ]; then
		git clone --filter=blob:none --no-checkout "$OPENCLASH_URL" package/openclash
	fi
	git -C package/openclash checkout -q "$OPENCLASH_REF"
	;;
esac
./scripts/feeds update -i
./scripts/feeds install -a
sed "s/^CONFIG_TARGET_mediatek_filogic_DEVICE_nradio_c8-660=y$/CONFIG_TARGET_mediatek_filogic_DEVICE_$profile=y/" "$cfg" > .config
if [ "$profile" = nradio_c8-660 ]; then
	cat >> .config <<'EOF'
CONFIG_KERNEL_SWAP=y
CONFIG_PACKAGE_zram-swap=y
CONFIG_PACKAGE_kmod-zram=y
CONFIG_KERNEL_ZRAM_BACKEND_LZ4=y
CONFIG_KERNEL_ZRAM_DEF_COMP_LZ4=y
CONFIG_PACKAGE_kmod-lib-lz4=y
EOF
fi
for extension in "$@"; do
	case "$extension" in
	docker) printf '%s\n' CONFIG_PACKAGE_dockerd=y CONFIG_PACKAGE_luci-app-dockerman=y ;;
	storage) printf '%s\n' CONFIG_PACKAGE_block-mount=y CONFIG_PACKAGE_kmod-fs-ext4=y CONFIG_PACKAGE_kmod-usb-storage=y CONFIG_PACKAGE_luci-app-ksmbd=y ;;
	openclash)
		test -f package/openclash/luci-app-openclash/Makefile &&
		test "$(git -C package/openclash rev-parse HEAD)" = "$OPENCLASH_REF" || {
			echo "Install the pinned OpenClash source as documented in README.md" >&2
			exit 1
		}
		# OpenClash needs the full dnsmasq; under firewall4 its transparent proxy also needs TPROXY and socket matching.
		# Its ruby scripts are short config helpers: YJIT would pull in a host Rust toolchain for no benefit.
		# Its LuCI pages are Lua CBI, which ucode LuCI only serves with luci-compat (and luci-lua-runtime).
		printf '%s\n' CONFIG_PACKAGE_luci-app-openclash=y CONFIG_PACKAGE_luci-compat=y '# CONFIG_PACKAGE_dnsmasq is not set' CONFIG_PACKAGE_dnsmasq-full=y \
			CONFIG_PACKAGE_kmod-nft-tproxy=y CONFIG_PACKAGE_kmod-nft-socket=y '# CONFIG_RUBY_ENABLE_YJIT is not set' ;;
	*) echo "Unknown optional extension: $extension" >&2; exit 1 ;;
	esac >> .config
done
make defconfig
if [ "$profile" = nradio_c8-660 ]; then
	grep -Fxq 'CONFIG_KERNEL_ZRAM_DEF_COMP_LZ4=y' .config
	grep -Fxq 'CONFIG_PACKAGE_zram-swap=y' .config
fi
grep -Fxq "CONFIG_TARGET_mediatek_filogic_DEVICE_$profile=y" .config || {
	echo "Missing target $profile" >&2
	exit 1
}
for selection in c8-cellular luci-ssl python3-pyserial sms-tool uqmi luci-i18n-base-zh-cn; do
	grep -qx "CONFIG_PACKAGE_$selection=y" .config || { echo "Missing $selection" >&2; exit 1; }
done
for extension in "$@"; do
	case "$extension" in
	docker) pkg=luci-app-dockerman ;;
	storage) pkg=luci-app-ksmbd ;;
	openclash) pkg=luci-app-openclash ;;
	esac
	grep -qx "CONFIG_PACKAGE_$pkg=y" .config || { echo "$pkg not selected" >&2; exit 1; }
	[ "$extension" != openclash ] || grep -qx "CONFIG_PACKAGE_luci-compat=y" .config || { echo "luci-compat not selected" >&2; exit 1; }
done
make -j"${JOBS:-4}" download
# pyserial 3.5 uses setuptools.build_meta; this feed revision omits its host prerequisite.
make -j"${JOBS:-4}" package/feeds/packages/python-setuptools/host/compile
make -j"${JOBS:-4}" world
