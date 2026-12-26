"""Read the default flow from RM520N 5GSM signalling. Keep only decoded session metadata in RAM."""
import ipaddress
import re
import signal
import struct
import time
from pathlib import Path

import serial

import cellular


CACHE = "nas-qos"
LOG_IDS = (0xb800, 0xb80a)  # plain incoming 5GSM and incoming 5GMM DL NAS transport


def crc16(data):
    value = 0xffff
    for byte in data:
        value ^= byte
        for _ in range(8):
            value = (value >> 1) ^ (0x8408 if value & 1 else 0)
    return value ^ 0xffff


class DiagnosticPort:
    def __init__(self, port):
        self.port = port
        self.buffer = b""

    def frames(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.buffer += self.port.read(min(65536, max(1, self.port.in_waiting)))
            while b"\x7e" in self.buffer:
                wire, self.buffer = self.buffer.split(b"\x7e", 1)
                packet = wire.replace(b"\x7d\x5e", b"\x7e").replace(b"\x7d\x5d", b"\x7d")
                if len(packet) >= 3 and crc16(packet[:-2]) == int.from_bytes(packet[-2:], "little"):
                    yield packet[:-2]
            if len(self.buffer) > 131072:
                self.buffer = b""

    def mask(self, op, data=b""):
        req = struct.pack("<III", 0x73, op, 11) + data
        frame = req + struct.pack("<H", crc16(req))
        self.port.write(frame.replace(b"\x7d", b"\x7d\x5d").replace(b"\x7e", b"\x7d\x5e") + b"\x7e")
        for reply in self.frames(3):
            if len(reply) >= 12 and reply[:8] == req[:8]:
                if reply[8:12] != bytes(4):
                    raise ValueError("模组拒绝诊断日志配置")
                return reply[12:]
        raise TimeoutError("诊断口未响应")


def nas_message(frame):
    if frame[:1] == b"\x98":
        frame = frame[8:]
    if len(frame) < 27 or frame[0] != 16 or int.from_bytes(frame[6:8], "little") not in LOG_IDS:
        return b""
    if frame[16:20] != b"\x01\x00\x00\x00":
        return b""
    msg = frame[23:]
    if msg[:3] == b"\x7e\x00\x68" and len(msg) >= 6 and msg[3] & 15 == 1:
        size = int.from_bytes(msg[4:6], "big")
        return msg[6:6+size] if len(msg) >= 6+size else b""
    return msg


def take(data, pos, size):
    if pos + size > len(data):
        raise ValueError("truncated NAS")
    return data[pos:pos+size], pos+size


def default_qfi(rules):
    pos = 0
    while pos < len(rules):
        header, pos = take(rules, pos, 3)
        rule, pos = take(rules, pos, int.from_bytes(header[1:], "big"))
        flags = rule[0]
        if flags >> 4 != 3:  # create rule, default QoS rule bit set
            continue
        end = 1
        for _ in range(flags & 15):
            packet_filter, end = take(rule, end, 2)
            _, end = take(rule, end, packet_filter[1])
        if len(rule) == end + 2:
            return rule[-1] & 63
    return None


def flow_grade(desc, qfi):
    pos = 0
    while pos < len(desc):
        flow, pos = take(desc, pos, 3)
        for _ in range(flow[2] & 63):
            param, pos = take(desc, pos, 2)
            value, pos = take(desc, pos, param[1])
            if flow[0] & 63 == qfi and param == b"\x01\x01" and value[0]:
                return value[0]
    return None


def decode_accept(msg):
    rules, pos = take(msg, 7, int.from_bytes(msg[5:7], "big"))
    qfi = default_qfi(rules)
    _, pos = take(msg, pos+1, msg[pos])  # session AMBR is displayed by the AT collector
    ies = {}
    while pos < len(msg):
        tag = msg[pos]
        pos += 1
        if tag >= 128:
            continue
        if tag == 0x59:
            _, pos = take(msg, pos, 1)
            continue
        size_bytes = 2 if tag in (0x75, 0x78, 0x79, 0x7b, 0x77, 0x72, 0x71) else 1
        size, pos = take(msg, pos, size_bytes)
        ies[tag], pos = take(msg, pos, int.from_bytes(size, "big"))
    name = ies.get(0x25, b"")
    labels = []
    pos = 0
    while pos < len(name):
        label, pos = take(name, pos+1, name[pos])
        if not re.fullmatch(rb"[a-zA-Z0-9_-]{1,63}", label):
            return None
        labels.append(label.decode("ascii").lower())
    grade = flow_grade(ies.get(0x79, b""), qfi)
    if not grade or not labels or labels[0] == "ims":
        return None
    addr = ies.get(0x29, b"")
    typ = addr[0] & 7 if addr else 0
    ipv4 = None
    iid = None
    if typ in (2, 3) and len(addr) >= 9:
        iid = addr[1:9].hex()
    offset = 9 if typ == 3 else 1
    if typ in (1, 3) and len(addr) >= offset+4:
        ipv4 = str(ipaddress.IPv4Address(addr[offset:offset+4]))
    return dict(value=grade, qfi=qfi, pdu=msg[1], dnn=".".join(labels), ipv4=ipv4, iid=iid)


def record(msg):
    if len(msg) < 4 or msg[0] != 46 or not 1 <= msg[1] <= 15:
        return
    typ = msg[3]
    if typ not in (0xc2, 0xcb, 0xd3):  # establishment accept, modification command, release command
        return
    previous = cellular.read_json(CACHE)
    result = None
    if typ == 0xc2:
        try:
            result = decode_accept(msg)
        except (ValueError, IndexError):
            pass
    if result:
        cellular.write_json(CACHE, dict(result, received=time.monotonic()))
    elif previous.get("pdu") == msg[1]:
        # A changed flow specification must never inherit an old grade.
        (cellular.RUN / CACHE).unlink(missing_ok=True)


def listen(port):
    dm = DiagnosticPort(port)
    old = dm.mask(4)
    group, count = struct.unpack_from("<II", old)
    if group != 11 or count <= 0x80a or len(old) != 8+(count+7)//8:
        raise ValueError("诊断口日志掩码不受支持")
    enabled = bytearray(old)
    for code in LOG_IDS:
        bit = code & 0xfff
        enabled[8+bit//8] |= 1 << (bit%8)
    # mask() supplies the equipment ID; SET takes only the count and bitmap after it.
    try:
        dm.mask(3, enabled[4:])
        if dm.mask(4) != enabled:
            raise ValueError("设置诊断日志后未得到确认")
        while True:
            for frame in dm.frames(5):
                record(nas_message(frame))
    finally:
        dm.mask(3, old[4:])


def main():
    def stop(*_):
        raise SystemExit()
    signal.signal(signal.SIGTERM, stop)
    while True:
        (cellular.RUN / CACHE).unlink(missing_ok=True)
        try:
            for entry in Path("/sys/class/tty").glob("ttyUSB*"):
                iface = (entry / "device").resolve().parent
                if ((iface / "bInterfaceNumber").read_text().strip() == "00" and
                        (iface.parent / "idVendor").read_text().strip() == "2c7c" and
                        (iface.parent / "idProduct").read_text().strip() == "0801"):
                    with serial.Serial("/dev/"+entry.name, 115200, timeout=0.5, write_timeout=3, exclusive=True) as port:
                        listen(port)
                    break
        except (OSError, ValueError, struct.error):
            pass
        finally:
            (cellular.RUN / CACHE).unlink(missing_ok=True)
        time.sleep(2)


if __name__ == "__main__":
    main()
