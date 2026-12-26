'use strict';
'require baseclass';
'require rpc';
'require poll';
'require cellular.ui-kit as Kit';

const params = {
	status: [], settings: [], extrasStatus: [], liveSignal: [], linkCounters: [], dashboardSystem: [], platformInfo: [], diagnostics: [],
	adapterSettings: [], saveAdapter: ['at_port','refresh_seconds'],
	modemIdentity: [], setModemField: ['field','previous','value'], redial: [], redialStatus: [], power: ['enabled'], pin: ['pin'],
	save: ['slot','apn','pdp','internal_count','auto_switch','quota_mib','cycle_day'],
	saveProfile: ['slot','apn','pdp','auth','username','password'],
	radio: ['mode','roam','lte','nr','nsa'], radioReadback: [], resetRadio: [], setCellPersistence: ['enabled'],
	cellLock: ['technology','pci','channel','scs','band'], cells: ['scan'], scanStatus: [],
	smsList: [], smsArchives: ['mailbox'], smsSend: ['number','message','request_id'], smsDeleteBatch: ['items'], smsClearLocal: ['mailbox'],
	forwardSettings: [], queueForwardTest: [], clearForwardLog: [],
	saveNotifications: ['notify_enabled','webhook','clear_webhook','notify_network','notify_quota','forward'],
	saveTrafficPlan: ['name','daily_quota_mib','quota_mib','cycle_day'], saveTrafficPolicy: ['mode','warn','daily_cut','cycle_cut'],
	editTrafficUsage: ['operation','bytes','cycle','mode'],
	saveFailover: ['failover','probe'], nat6Status: [], setNat6: ['enabled'], ttlStatus: [], setTtl: ['enabled','ttl','hop_limit'],
	atQuery: ['command','confirmed'],
	optStatus: [], optInsights: [], optCommand: ['command','country'], saveWifi: ['enabled','allow_dfs'],
	optModels: ['protocol','base_url','api_key'], optTestModel: ['protocol','base_url','model','api_key','json_mode','effort'],
	saveOptimizer: ['mode','decision_minutes','min_dwell_minutes','gain_percent','quiet_hours','speedtest_url','speedtest_daily_mb',
		'cloud_enabled','cloud_mode','cloud_url','cloud_token','clear_cloud_token',
		'provider_protocol','provider_base_url','provider_model','provider_api_key','clear_provider_api_key','provider_json_mode','provider_effort'],
	placementStatus: [], placement: ['action','label','turns','headings']
};
const declared = {};
// Calls c8.cellular and turns an {error} reply into an exception. Background jobs report failure as a state of their
// own, with the reason next to it, so those replies are passed on.
async function call(method, ...args) {
	declared[method] ||= rpc.declare({object:'c8.cellular', method, params:params[method], reject:true, nobatch:true});
	const value = await declared[method](...args) || {};
	if (value.error && !value.state) throw new Error(value.error);
	return value;
}
// For loaders: a failed read becomes {error} so the page can still render and say so.
const read = (method, ...args) => call(method, ...args).catch(error => ({error:Kit.message(error)}));

const slots = {external:'外置 SIM', internal1:'内置 SIM 1', internal2:'内置 SIM 2'};
const operators = {'46000':'中国移动', '46002':'中国移动', '46004':'中国移动', '46007':'中国移动', '46008':'中国移动',
	'46001':'中国联通', '46006':'中国联通', '46009':'中国联通', '46003':'中国电信', '46005':'中国电信', '46011':'中国电信', '46015':'中国广电'};
const simStates = {'READY':'已就绪', 'NOT INSERTED':'未插卡', 'SIM PIN':'等待 PIN', 'SIM PUK':'等待 PUK', 'BUSY':'正忙'};
// Service numbers people know by name.
const carriers = {'10010':'中国联通', '10086':'中国移动', '10000':'中国电信', '10099':'中国广电'};
const senderName = who => carriers[who] ? carriers[who] + '（' + who + '）' : who;
const operator = code => operators[code] || code || '';

const two = n => String(n).padStart(2, '0');
const hm = date => two(date.getHours()) + ':' + two(date.getMinutes());
// "18:40", "昨天 18:40" or "10 月 3 日 18:40"
function when(epoch, brief) {
	if (!epoch) return '—';
	const date = new Date(epoch * 1000), today = new Date();
	if (date.toDateString() === today.toDateString()) return hm(date);
	const yesterday = new Date(today);
	yesterday.setDate(today.getDate() - 1);
	const day = date.toDateString() === yesterday.toDateString() ? '昨天' :
		(date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + ' 年 ') + (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日';
	return brief ? day : day + ' ' + hm(date);
}
// "2026-10-01" → "10 月 1 日"
function day(text) {
	const match = /^\d{4}-(\d\d)-(\d\d)$/.exec(text || '');
	return match ? Number(match[1]) + ' 月 ' + Number(match[2]) + ' 日' : text || '—';
}
function duration(seconds) {
	if (!Number.isFinite(seconds)) return null;
	const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
	if (!minutes) return '不到 1 分钟';
	if (!hours) return minutes + ' 分钟';
	if (!days) return hours + ' 小时' + (hours < 3 && minutes % 60 ? ' ' + minutes % 60 + ' 分' : '');
	return days + ' 天' + (hours % 24 ? ' ' + hours % 24 + ' 小时' : '');
}
// [number, unit] with binary prefixes, sized for reading rather than for accounting.
function size(bytes) {
	if (bytes == null || !Number.isFinite(Number(bytes))) return ['—', ''];
	let n = Number(bytes), i = 0;
	const units = ['B','KiB','MiB','GiB','TiB'];
	while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; }
	return [i ? n.toFixed(Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : 2).replace(/\.0+$/, '') : String(Math.round(n)), units[i]];
}
const bytes = value => size(value).filter(Boolean).join(' ');
const minus = value => value == null ? '—' : String(value).replace('-', '−');

/* ---------- cells ---------- */
const NR = [[1,422000,434000],[3,361000,376000],[5,173800,178800],[8,185000,192000],[28,151600,160600],[41,499200,537999],[78,620000,653333],[79,693334,733333]];
const LTE = [[1,0,599],[2,600,1199],[3,1200,1949],[5,2400,2649],[7,2750,3449],[8,3450,3799],[28,9210,9659],[34,36200,36349],[38,37750,38249],[39,38250,38649],[40,38650,39649],[41,39650,41589]];
const isNR = technology => /NR|5G/i.test(technology || '');
function bandOf(technology, channel) {
	const hit = (isNR(technology) ? NR : LTE).find(([, low, high]) => channel >= low && channel <= high);
	return hit ? (isNR(technology) ? 'n' : 'B') + hit[0] : null;
}
// The short name used everywhere: band and PCI, e.g. "n78 · 529" (with no-break spaces).
const cellName = (technology, channel, pci) => (bandOf(technology, channel) || channel) + '\u00a0·\u00a0' + pci;
// Backend labels look like "NR 627264/529" or "自动选网".
function parseLabel(label) {
	const match = /^(NR|LTE) (\d+)\/(\d+)$/.exec(label || '');
	return match ? {technology:match[1], channel:Number(match[2]), pci:Number(match[3]), name:cellName(match[1], Number(match[2]), Number(match[3]))} : null;
}
const labelName = label => parseLabel(label)?.name || label || '—';
// Shortens every cell mentioned inside a backend sentence.
const shorten = text => String(text ?? '').replace(/\b(NR|LTE) (\d+)\/(\d+)\b/g, m => labelName(m));
const rat = technology => ({'NR5G-SA':'5G SA', 'NR5G-NSA':'5G NSA', 'NR SA':'5G SA', 'NR NSA':'5G NSA', 'LTE':'4G'})[technology] || (isNR(technology) ? '5G' : technology);
const servingSignal = status => (status.signals || []).filter(row => row.pci != null && row.channel != null).slice(-1)[0] ||
	(status.signals || []).filter(row => row.rsrp != null).slice(-1)[0] || {};

/* ---------- states shared by several pages ---------- */
const url = path => L.url('admin', ...path.split('/'));
const held = extra => extra?.usage?.hold || '';
// What the pages say while the data plan is used up.
function holdText(extra) {
	const usage = extra.usage || {}, daily = /每日/.test(usage.hold);
	const quota = daily ? usage.daily_quota_mib : usage.quota_mib;
	return {title:'流量用完，蜂窝已暂停',
		note:(daily ? '今天的 ' : '本期 ') + bytes((quota || 0) * 1048576) + ' 用完了，' + (daily ? '明天' : day(usage.cycle_end)) + '自动恢复。'};
}
const raise = Kit.html`<a class="btn primary" href="${url('cellular/traffic/plan')}">提高额度</a>`;
// "off", "scan", "lost" or "" for a status reply. A single missed read also sets `stale`, so wait before calling it lost.
function modemState(status) {
	if (status.enabled === false) return 'off';
	if (status.scanning) return 'scan';
	// A modem that answers nothing still leaves a fresh report behind, just without a model.
	if (!status.observed || 'model' in status && !status.model) return 'lost';
	return (status.stale || status.error) && Date.now() / 1000 - status.observed > 90 ? 'lost' : '';
}

// The modem reports nothing while it scans all bands, which must not look like a crash.
async function status() {
	const reply = await read('status');
	if (modemState(reply) === 'lost' && ['queued','running'].includes((await read('scanStatus')).state)) reply.scanning = true;
	return reply;
}
const unread = '还没读到路由器上的设置，稍等再试';

let interval = null;
function pollInterval() {
	return interval ||= read('adapterSettings').then(({refresh_seconds}) =>
		Number.isInteger(refresh_seconds) && refresh_seconds >= 5 && refresh_seconds <= 60 ? refresh_seconds : 10);
}
// render() runs before LuCI attaches the page, so only a page that was there and left counts as gone.
function alive(node) {
	const born = performance.now();
	let attached = false;
	return () => node.isConnected ? attached = true : !attached && performance.now() - born < 30000;
}
// Polls while the page is on screen; one failing read never stops the others.
function every(seconds, node, job) {
	const here = alive(node);
	const tick = async () => {
		if (!here()) { poll.remove(tick); return; }
		if (!document.hidden) try { await job(); } catch (error) { console.warn(error); }
	};
	poll.add(tick, seconds);
}
// Repeats a job every few seconds while `busy()` holds; used to follow something the user just started.
async function soon(node, busy, job, pause = 3000) {
	const here = alive(node);
	while (here() && busy()) {
		await new Promise(resolve => setTimeout(resolve, pause));
		if (here()) try { await job(); } catch (error) { console.warn(error); }
	}
}
const tabsFor = (label, items) => current => Kit.tabs(label, items.map(([path, text]) => [url(path), text]), url(current));
const smsTabs = tabsFor('短信', [['cellular/sms/inbox','收件箱'], ['cellular/sms/forward','转发']]);
const trafficTabs = tabsFor('流量', [['cellular/traffic/usage','用量'], ['cellular/traffic/plan','套餐与限额']]);
const advancedTabs = tabsFor('高级设置', [['cellular/advanced/modem','模组'], ['cellular/advanced/exit','出口与 TTL'], ['cellular/advanced/at','AT 终端']]);
// Redial runs in the background; report how it ended while the page is still open.
async function redial(node, done) {
	await call('redial');
	Kit.toast('正在重新拨号');
	(async () => {
		for (let i = 0; i < 70 && node.isConnected; i++) {
			await new Promise(resolve => setTimeout(resolve, 3000));
			const job = await read('redialStatus');
			if (['queued','running'].includes(job.state) || job.error && !job.state) continue;
			const got = [job.ipv4 && 'IPv4', job.ipv6 && 'IPv6'].filter(Boolean).join(' 和 ');
			if (job.state === 'done') Kit.toast('拨号成功' + (got ? '，拿到了 ' + got + ' 地址' : ''));
			else if (job.state === 'failed') Kit.toast('重新拨号没有成功' + (job.error ? '：' + job.error : ''), true);
			await done?.();
			return;
		}
	})();
}
const nobuttons = {handleSaveApply:null, handleSave:null, handleReset:null};

return baseclass.extend({call, read, slots, carriers, senderName, operators, operator, simStates, hm, when, day, duration, size, bytes, minus, isNR, bandOf, cellName, parseLabel,
	labelName, shorten, rat, servingSignal, url, held, holdText, raise, modemState, status, unread, redial, soon, smsTabs, trafficTabs, advancedTabs, pollInterval, resetInterval() { interval = null; }, alive, every, nobuttons});
