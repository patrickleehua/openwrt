'use strict';
'require baseclass';
'require rpc';
'require cellular.ui-kit as Kit';

const status = rpc.declare({ object: 'c8.cellular', method: 'status', reject:true, nobatch:true });
const slots = { external: '外置 SIM', internal1: '内置 SIM 1', internal2: '内置 SIM 2' };
const operators = { '46000': '中国移动', '46002': '中国移动', '46007': '中国移动', '46008': '中国移动',
	'46001': '中国联通', '46006': '中国联通', '46009': '中国联通', '46003': '中国电信', '46005': '中国电信',
	'46011': '中国电信', '46015': '中国广电' };
const simStates = {'READY':'已就绪','NOT INSERTED':'未插卡','SIM PIN':'等待 PIN','SIM PUK':'等待 PUK','BUSY':'正忙'};

function words(value, fallback) {
	if (Array.isArray(value)) return value.map(v => words(v, '')).filter(Boolean).join(' · ') || fallback;
	return value == null || value === '' ? fallback : String(value);
}
function text(value) { return document.createTextNode(words(value, '—')); }
function time(value) { return value ? new Date(value * 1000).toLocaleString() : '尚未采集'; }
function bytes(value) {
	if (value == null || !Number.isFinite(Number(value))) return '—';
	let n = Number(value), i = 0;
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
	return n.toLocaleString(undefined, {maximumFractionDigits: i ? 2 : 0}) + ' ' + units[i];
}
function summary(s) {
	const observed = s.observed && !s.stale && !s.error;
	const signal = (s.signals || []).filter(x => x.rsrp != null).slice(-1)[0] || {};
	const connection = s.enabled === false ? '模组已关闭' : !s.observed ? '等待采集' : !observed ? '状态待更新' :
		s.up ? '已连接' : s.pending ? '正在拨号' : '未连接';
	return Kit.grid([
		Kit.metric('蜂窝连接', connection, {detail:s.error || time(s.observed), tone:observed && s.up ? 'success' : 'neutral'}),
		Kit.metric('当前网络', s.technology, {detail:[operators[s.operator] || s.operator, s.band].filter(Boolean).join(' · ')}),
		Kit.metric('当前卡槽', slots[s.active], {detail:simStates[s.sim] || s.sim}),
		Kit.metric('参考信号功率', signal.rsrp == null ? null : signal.rsrp + ' dBm', {detail:signal.technology})
	]);
}
function styles() {
	Kit.styles();
	if (!document.getElementById('c8cell-styles'))
		document.head.appendChild(E('link', {id: 'c8cell-styles', rel: 'stylesheet', href: L.resource('c8cell/dashboard.css')}));
}
const adapterSettings = rpc.declare({object:'c8.cellular', method:'adapterSettings', reject:true, nobatch:true});
async function pollInterval() {
	const {refresh_seconds} = await adapterSettings();
	return Number.isInteger(refresh_seconds) && refresh_seconds >= 5 && refresh_seconds <= 60 ? refresh_seconds : 10;
}
return baseclass.extend({ status, slots, operators, simStates, text, time, bytes, summary, styles, adapterSettings, pollInterval });
