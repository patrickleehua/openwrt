#!/bin/sh
# Run in a disposable Linux network namespace with root, ip-full, nft, ping and Python.
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")/../files" && pwd)
export PYTHONPATH="$base" PYTHONDONTWRITEBYTECODE=1
py=${PYTHON:-python3}
for ns in c8client c8carrier; do ip netns add "$ns"; ip -n "$ns" link set lo up; done
ip link add br-test type veth peer name client0 netns c8client
ip link add wwan-test type veth peer name tower0 netns c8carrier
ip link set br-test up
ip link set wwan-test up
ip -n c8client link set client0 up
ip -n c8carrier link set tower0 up
[ "$(cat /proc/sys/net/ipv6/conf/all/forwarding)" = 1 ] || exit 1
ip -6 addr add fe80::1/64 dev br-test nodad
ip -6 addr add fe80::3/64 dev wwan-test nodad
ip -n c8carrier -6 addr add fe80::4/64 dev tower0 nodad
ip -6 addr add 2001:db8:10::2/64 dev wwan-test nodad
ip -n c8carrier -6 addr add 2001:db8:10::1/64 dev tower0 nodad
ip -n c8carrier -6 addr add 2001:db8:ab::9/128 dev lo nodad
ip -n c8client -6 addr add fe80::2/64 dev client0 nodad
for a in 2001:db8:10:1::5 2001:db8:99::5 fd01::5; do
    ip -n c8client -6 addr add "$a/128" dev client0 nodad
done
ip -n c8client -6 route add default via fe80::1 dev client0
ip -6 route add 2001:db8:10:1::5/128 dev br-test
ip -n c8carrier -6 route add 2001:db8:10:1::5/128 via 2001:db8:10::2 dev tower0
ip -6 route add default from 2001:db8:10::/48 via 2001:db8:10::1 dev wwan-test
ping_from() { ip netns exec c8client ping -6 -q -c1 -W2 -I "$1" 2001:db8:ab::9 >/dev/null; }
ping_from 2001:db8:10:1::5
if ping_from 2001:db8:99::5; then exit 1; fi
if ping_from fd01::5; then exit 1; fi
"$py" - <<'PY'
import nat6 as n
from pathlib import Path
link=dict(lan="br-test", dev="wwan-test", idx=int(Path("/sys/class/net/wwan-test/ifindex").read_text()),
          gw="2001:db8:10::1", native=["2001:db8:10::/48"])
n.write(n.INCLUDE, n.render(link))
n.write(n.REPLIES, n.render_reply(link))
n.change_routes(link)
n.change_routes(link)
assert sum(n.owned(r) for r in n.rules()) == 1
assert sum(n.owned_reply(r) for r in n.rules()) == 1
PY
# FW4_PRINT is output of the target's installed fw4 renderer. The namespace's
# test router explicitly forwards these two test interfaces; no modem is needed.
nft -f "$FW4_PRINT"
nft insert rule inet fw4 input meta l4proto 58 accept
nft insert rule inet fw4 forward iifname br-test accept
nft insert rule inet fw4 forward iifname wwan-test accept
for a in 2001:db8:10:1::5 2001:db8:99::5 fd01::5; do ping_from "$a"; done
nft list chain inet fw4 srcnat
nft list chain inet fw4 mangle_prerouting
nft list chain inet fw4 srcnat | grep -Eq 'counter packets 2 bytes'
"$py" - <<'PY'
import nat6 as n
n.change_routes(None)
n.INCLUDE.unlink()
n.REPLIES.unlink()
assert not any(n.owned(r) or n.owned_reply(r) for r in n.rules())
assert not n.table_routes(n.TABLE) and not n.table_routes(n.BACK_TABLE)
PY
nft -f "$FW4_PRINT"
! nft list chain inet fw4 srcnat | grep -q 'c8-cellular LAN'
! nft list chain inet fw4 mangle_prerouting | grep -q 'c8-cellular LAN'
echo "PASS: current prefix native, old prefix + ULA translated with return traffic, clean removal"
