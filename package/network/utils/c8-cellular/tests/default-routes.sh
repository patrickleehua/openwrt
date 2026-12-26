#!/bin/sh
# Run the packaged first-boot script against real target UCI using qemu-user.
set -eu
root=${1:?extracted target rootfs}
defaults="$root/etc/uci-defaults/95-c8-cellular"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/config" "$work/changes"
uci() { qemu-aarch64-static -L "$root" "$root/sbin/uci" -c "$work/config" -t "$work/changes" "$@"; }
board_name() { echo "$board"; }
config_load() { :; }
config_foreach() { :; }
sed '/^\. \/lib\/functions.sh$/d' "$defaults" > "$work/defaults"
touch "$work/config/firewall" "$work/config/luci"
check() {
	board="$1"
	printf "config interface 'wan'\n option proto '%s'\n option device '%s'\n" "$2" "$3" > "$work/config/network"
	[ "$4" = absent ] || uci set "network.wan.metric=$4"
	[ "$5" = absent ] || uci set "network.wan.dns_metric=$5"
	printf "config dnsmasq\n" > "$work/config/dhcp"
	if [ "${8:-}" = custom ]; then
		uci set network.wan.peerdns=1
		uci add_list network.wan.dns=10.10.10.10
		uci set 'dhcp.@dnsmasq[0].dnsforwardmax=300'
		uci commit dhcp
	fi
	uci commit network
	(. "$work/defaults")
	(. "$work/defaults")
	[ "$(uci -q get network.wan.metric || echo absent)" = "$6" ]
	[ "$(uci -q get network.wan.dns_metric || echo absent)" = "$7" ]
	[ "$(uci get network.cellular.metric)" = 30 ]
	if [ "${8:-}" = custom ]; then
		[ "$(uci get network.wan.peerdns)" = 1 ]
		[ "$(uci get network.wan.dns)" = 10.10.10.10 ]
		[ "$(uci get 'dhcp.@dnsmasq[0].dnsforwardmax')" = 300 ]
	elif [ "$6" = 60 ] && [ "$7" = 60 ]; then
		[ "$(uci get network.wan.peerdns)" = 0 ]
		[ "$(uci get network.wan.dns)" = "223.5.5.5 119.29.29.29" ]
		[ "$(uci get 'dhcp.@dnsmasq[0].dnsforwardmax')" = 512 ]
	else
		! uci -q get network.wan.peerdns >/dev/null
	fi
	printf 'PASS %s %s %s metric=%s dns_metric=%s\n' "$board" "$2" "$3" "$6" "$7"
}
check nradio,c8-660-64m dhcp eth1 absent absent 60 60
check nradio,c8-660-64m dhcp eth1 0 absent 0 60
check nradio,c8-660-64m dhcp eth1 absent 0 60 0
check nradio,c8-660-64m dhcp eth1 18 9 18 9
check nradio,c8-660-64m static eth1 absent absent absent absent
check nradio,c8-660-64m dhcp eth2 absent absent absent absent
check nradio,c8-660 dhcp eth1 absent absent 60 60
check nradio,c8-660 dhcp eth1 60 60 60 60 custom
check nradio,c8-660 dhcp eth1 0 9 0 9
check nradio,c8-660 static eth1 absent absent absent absent
