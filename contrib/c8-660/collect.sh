#!/bin/sh
# Collect completed build outputs only after inspecting the C8 image.
set -eu
dest=${1:?destination directory}
target=bin/targets/mediatek/filogic
profile=$(sed -n 's/^CONFIG_TARGET_mediatek_filogic_DEVICE_\(nradio_c8-660[-a-z0-9]*\)=y$/\1/p' .config)
case "$profile" in
nradio_c8-660-64m|nradio_c8-660) ;;
*) echo "Expected one configured C8-660 profile" >&2; exit 1 ;;
esac
set -- "$target"/*-"$profile"-squashfs-sysupgrade.bin
[ "$#" = 1 ] && [ -s "$1" ]
prefix=${1%-squashfs-sysupgrade.bin}
if grep -qi 'netguard' "$prefix.manifest"; then
    echo "Unexpected guard package in public image" >&2
    exit 1
fi
mkdir -p "$dest"
for file in "$dest"/*.bin; do
	[ -f "$file" ] || continue
	case "${file##*/}" in
	"${prefix##*/}"-squashfs-sysupgrade.bin|"${prefix##*/}"-initramfs-kernel.bin) ;;
	*) echo "Choose a separate destination for $profile" >&2; exit 1 ;;
	esac
done
python3 contrib/c8-660/inspect-image.py --profile "$profile" "$1" > "$dest/image-check.log"
cp "$1" "$dest/"
for file in "$prefix"-initramfs-kernel.bin "$prefix".manifest "$target"/*.buildinfo "$target"/profiles.json; do
	[ -f "$file" ] && cp "$file" "$dest/"
done
cp .config "$dest/openwrt.config"
temporary=$(mktemp -d "$dest/.apk-XXXXXXXX")
trap 'rm -rf "$temporary"' EXIT
# The repository index authenticates feed downloads. Standalone installation
# also needs an APK signature trusted by the keys built into this image.
set -- build_dir/target-*/root-mediatek/etc/apk/keys
[ "$#" = 1 ] && [ -d "$1" ]
apktool=staging_dir/host/bin/apk
keys=$(realpath "$1")
for pkg in c8-cellular luci-lib-cellular-ui luci-theme-aurora; do
	release=$(awk -v pkg="$pkg" '$1 == pkg && $2 == "-" { print $3 }' "$prefix.manifest")
	[ -n "$release" ]
	set -- bin/packages/*/base/"$pkg-$release.apk"
	[ "$#" = 1 ] && [ -s "$1" ]
	apk="$temporary/${1##*/}"
	cp "$1" "$apk"
	if ! "$apktool" --keys-dir "$keys" verify "$apk" >/dev/null 2>&1; then
		"$apktool" adbsign --allow-untrusted --reset-signatures --sign-key private-key.pem "$apk"
	fi
	"$apktool" --keys-dir "$keys" verify "$apk"
done
mv "$temporary"/*.apk "$dest/"
(cd "$dest" && sha256sum *.bin *.apk > SHA256SUMS)
