'use strict';
'require view';
'require rpc';
'require poll';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const rpcStatus = rpc.declare({object:'c8.cellular', method:'optStatus', reject:true, nobatch:true});
const rpcSave = rpc.declare({object:'c8.cellular', method:'saveOptimizer', reject:true, nobatch:true,
	params:['mode','decision_minutes','min_dwell_minutes','gain_percent','quiet_hours','speedtest_url','speedtest_daily_mb',
		'cloud_enabled','cloud_mode','cloud_url','cloud_token','clear_cloud_token',
		'provider_protocol','provider_base_url','provider_model','provider_api_key','clear_provider_api_key',
		'provider_json_mode','provider_effort']});
const rpcCommand = rpc.declare({object:'c8.cellular', method:'optCommand', params:['command','country'], reject:true, nobatch:true});
const rpcModels = rpc.declare({object:'c8.cellular', method:'optModels', params:['protocol','base_url','api_key'],
	reject:true, nobatch:true});
const rpcTest = rpc.declare({object:'c8.cellular', method:'optTestModel',
	params:['protocol','base_url','model','api_key','json_mode','effort'], reject:true, nobatch:true});
const rpcInsights = rpc.declare({object:'c8.cellular', method:'optInsights', reject:true, nobatch:true});
const rpcWifi = rpc.declare({object:'c8.cellular', method:'saveWifi', params:['enabled','allow_dfs'], reject:true, nobatch:true});

const modes = [['off','关闭','停止学习，不改动小区锁定'],['suggest','只建议','持续学习，只在日志里给出建议'],
	['auto','自动','按策略试切换，变差自动回退']];
const cloudModes = [['direct','直连模型','路由器直接调用模型 API'],['relay','自建中转','路由器只连接你自己的中转服务']];
const protocols = [['anthropic_messages','Anthropic Messages'],['openai_responses','OpenAI Responses'],
	['openai_chat_completions','OpenAI Chat Completions']];
const presets = [
	['anthropic','Anthropic','anthropic_messages','https://api.anthropic.com'],
	['openai','OpenAI','openai_responses','https://api.openai.com/v1'],
	['deepseek','DeepSeek','openai_chat_completions','https://api.deepseek.com/v1'],
	['bailian','阿里云百炼','openai_chat_completions','https://dashscope.aliyuncs.com/compatible-mode/v1'],
	['ark','火山方舟','openai_chat_completions','https://ark.cn-beijing.volces.com/api/v3'],
	['kimi','Kimi 月之暗面','openai_chat_completions','https://api.moonshot.cn/v1'],
	['glm','智谱 GLM','openai_chat_completions','https://open.bigmodel.cn/api/paas/v4'],
	['custom','自定义（OpenAI 兼容）','openai_chat_completions','']
];
const jsonModes = [['prompt','提示词约束'],['object','JSON 对象'],['schema','JSON Schema']];
const efforts = [['','默认'],['low','低'],['medium','中'],['high','高']];
const kinds = {action:['切换','success'],rollback:['回退','warning'],guard:['兜底','danger'],suggest:['建议','info'],
	cloud:['云端','info'],error:['错误','danger'],info:['信息','neutral']};
const owners = {optimizer:'优化器',inherited:'启动前已有',manual:'手动设置'};
const NS = 'http://www.w3.org/2000/svg';
const ARC = 'M50 8a42 42 0 1 1 0 84a42 42 0 1 1 0-84';
let uid = 0;

async function checked(promise) {
	const value = await promise;
	if (value?.error) throw new Error(value.error);
	return value;
}
function t(value) { return document.createTextNode(value == null || value === '' ? '—' : String(value)); }
function words(...parts) { return parts.filter(v => v != null && v !== '').join(' · '); }
function unit(value, suffix) { return value == null || value === '' ? null : value + suffix; }
function nextId(prefix) { return 'c8o-' + prefix + '-' + (++uid); }
function styles() {
	C.styles();
	if (!document.getElementById('c8o-styles'))
		document.head.appendChild(E('link',{id:'c8o-styles', rel:'stylesheet', href:L.resource('c8cell/optimizer.css')}));
}
function stamp(epoch) {
	if (!epoch) return '—';
	const date = new Date(epoch * 1000), now = new Date();
	const hm = date.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', hour12:false});
	return date.toDateString() === now.toDateString() ? hm :
		String(date.getMonth() + 1).padStart(2,'0') + '-' + String(date.getDate()).padStart(2,'0') + ' ' + hm;
}
function clockOf(seconds) {
	const s = Math.max(0, Math.round(Number(seconds) || 0));
	return Math.floor(s / 60) + ':' + String(s % 60).padStart(2,'0');
}
function tone(q) {
	return q == null ? 'neutral' : q >= 70 ? 'success' : q >= 50 ? 'info' : q >= 30 ? 'warning' : 'danger';
}
function originOf(url) {
	try { return new URL(url).origin; } catch (error) { return ''; }
}
function normalUrl(url) { return String(url || '').trim().replace(/\/+$/,'').toLowerCase(); }
function svg(tag, attrs, children) {
	const node = document.createElementNS(NS, tag);
	for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
	for (const child of children || []) node.appendChild(child);
	return node;
}
// 270° arc gauge; the value arc and number share the quality tone.
function gauge(label) {
	const arc = () => svg('path',{d:ARC, pathLength:100, transform:'rotate(-135 50 50)'});
	const track = arc(), fill = arc();
	track.setAttribute('class','c8o-gauge-track');
	fill.setAttribute('class','c8o-gauge-fill');
	const number = E('strong',{},'—'), caption = E('span',{},label);
	const node = E('div',{class:'c8o-gauge', role:'meter', 'aria-label':label, 'aria-valuemin':0, 'aria-valuemax':100,
		'data-tone':'neutral'}, [svg('svg',{viewBox:'0 0 100 100', 'aria-hidden':'true', focusable:'false'},[track, fill]),
		E('div',{class:'c8o-gauge-label'},[number, caption])]);
	return {node, caption, set(value, text, digits = 0) {
		const v = value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.min(100, Number(value)));
		node.setAttribute('data-tone', tone(v));
		fill.style.strokeDashoffset = 75 - (v == null ? 0 : v * .75);
		number.textContent = v == null ? '—' : Number(value).toFixed(digits);
		if (v == null) { node.removeAttribute('aria-valuenow'); node.removeAttribute('aria-valuetext'); }
		else { node.setAttribute('aria-valuenow', v); node.setAttribute('aria-valuetext', text || String(v)); }
	}};
}
function numberInput(value, min, max) {
	const node = E('input',{type:'number', min, max, step:1, required:true, inputmode:'numeric', class:'cbi-input-text'});
	node.value = value;
	return node;
}
function textInput(value, attrs) {
	const node = E('input',Object.assign({type:'text', class:'cbi-input-text', spellcheck:'false'}, attrs));
	node.value = value ?? '';
	return node;
}
function select(options, value) {
	const node = E('select',{class:'cbi-input-select'}, options.map(([v, l]) => E('option',{value:v},[l])));
	node.value = value;
	return node;
}
function checkbox(value) {
	const node = E('input',{type:'checkbox'});
	node.checked = !!value;
	return node;
}
function integer(node, label) {
	if (!node.reportValidity() || !Number.isInteger(node.valueAsNumber)) throw new Error(label + '须为有效整数');
	return node.valueAsNumber;
}
// Kit.field keeps the visible <label>; the hint is linked by aria-describedby so the accessible name stays short.
function field(label, control, hint, wide) {
	const node = Kit.field(label, control);
	const cls = 'c8o-field' + (wide ? ' c8o-wide' : '');
	if (!hint) return E('div',{class:cls},[node]);
	const note = E('small',{class:'c8o-hint', id:nextId('hint')},[hint]);
	control.setAttribute('aria-describedby', note.id);
	return E('div',{class:cls},[node, note]);
}
// Segmented choice built from real radio buttons, so arrow keys and screen readers work natively.
function segmented(legend, name, options, value) {
	const inputs = options.map(([v, title, detail]) => {
		const titleId = nextId('t'), detailId = nextId('d');
		const input = E('input',{type:'radio', name, value:v, 'aria-labelledby':titleId, 'aria-describedby':detailId});
		input.checked = v === value;
		return [input, E('label',{class:'c8o-choice-option'},[input,
			E('span',{},[E('strong',{id:titleId},[title]), E('small',{id:detailId},[detail])])])];
	});
	return {
		node: E('fieldset',{class:'c8o-choice'},[E('legend',{},[legend]),
			E('div',{class:'c8o-choice-options', style:'--count:' + options.length}, inputs.map(([, l]) => l))]),
		inputs: inputs.map(([i]) => i),
		get value() { return (inputs.find(([i]) => i.checked) || inputs[0])[0].value; }
	};
}
function card(cls, title, children, aside) {
	return E('section',{class:'c8o-card ' + cls},[
		title ? E('div',{class:'c8o-card-head'},[E('h3',{},[title]), aside || '']) : '',
		...children
	]);
}

/* ---------- 数据与分析 ---------- */
const actions = {keep:['保持当前','neutral'], switch:['切换小区','success'], unlock:['恢复自动选网','info'], explore:['探索试运行','warning']};
const sources = {local:'本地规则', model:'判断模型', cloud:'云端'};
const exchangeKinds = {decide:'决策请求', policy:'策略请求', report:'统计上报', direct:'直连决策', test:'测试连接'};
// IMEI/IMSI are 15 digits, ICCID 19-20: none of these may ever appear in what leaves the router.
const IDENTIFIER = /(^|[^0-9])[0-9]{15,20}([^0-9]|$)/;

function pct(value) { return value == null || !Number.isFinite(Number(value)) ? null : Math.round(Number(value) * 100); }
function fixed(value, digits = 1) { return value == null || !Number.isFinite(Number(value)) ? null : Number(value).toFixed(digits); }
function pretty(value) {
	if (value == null) return null;
	if (typeof value === 'string') {
		try { return JSON.stringify(JSON.parse(value), null, 2); } catch (error) { return value; }
	}
	return JSON.stringify(value, null, 2);
}
async function copyText(text) {
	if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
	const area = E('textarea',{readonly:'', style:'position:fixed;inset-inline-start:-9999px;top:0;opacity:0'});
	area.value = text;
	document.body.appendChild(area);
	area.select();
	try { if (!document.execCommand('copy')) throw new Error('浏览器不允许复制'); }
	finally { area.remove(); }
}
function codeBlock(title, value, hint) {
	const text = pretty(value);
	const button = E('button',{type:'button', class:'btn cbi-button-neutral c8o-copy', 'aria-label':'复制' + title, disabled:text == null ? '' : null},'复制');
	button.addEventListener('click', async () => {
		try { await copyText(text); button.textContent = '已复制'; }
		catch (error) { button.textContent = '复制失败'; }
		window.setTimeout(() => { button.textContent = '复制'; }, 1500);
	});
	return E('div',{class:'c8o-code'},[
		E('div',{class:'c8o-code-head'},[E('strong',{},[title]), hint ? E('small',{class:'c8o-muted'},[hint]) : '', button]),
		text == null ? E('p',{class:'c8o-muted c8o-code-empty'},'（无）') : E('pre',{tabindex:0, 'aria-label':title},[text])
	]);
}
// Range strip 0–100: model mean ± sd as a band, history as a diamond, current quality and switch threshold as rules.
function rangeStrip(c, now, required) {
	const clamp = v => Math.max(0, Math.min(100, Number(v)));
	const mean = Number(c.predicted_q), sd = Math.abs(Number(c.predicted_sd)) || 0;
	const parts = [];
	if (now != null) parts.push(E('i',{class:'c8o-range-now', style:'--at:' + clamp(now)}));
	if (required != null) parts.push(E('i',{class:'c8o-range-need', style:'--at:' + clamp(required)}));
	if (Number.isFinite(mean)) {
		parts.push(E('i',{class:'c8o-range-band', style:'--from:' + clamp(mean - sd) + ';--to:' + clamp(mean + sd)}));
		parts.push(E('i',{class:'c8o-range-mean', 'data-tone':tone(mean), style:'--at:' + clamp(mean)}));
	}
	if (c.history_q != null && Number.isFinite(Number(c.history_q)))
		parts.push(E('i',{class:'c8o-range-hist', style:'--at:' + clamp(c.history_q)}));
	return E('div',{class:'c8o-range', 'aria-hidden':'true'}, parts);
}
function stage(n, title, hint, body) {
	return E('li',{class:'c8o-stage'},[
		E('div',{class:'c8o-stage-label'},[E('span',{class:'c8o-stage-num', 'aria-hidden':'true'},[String(n)]),
			E('div',{},[E('strong',{},[title]), E('small',{class:'c8o-muted'},[hint])])]),
		E('div',{class:'c8o-stage-body'}, body)]);
}
function analysisView(a) {
	if (!a) return E('div',{class:'c8o-empty'},[E('strong',{},'还没有分析结果'),
		E('p',{class:'c8o-muted'},'优化器每个决策周期会在这里展示完整推理：测量 → 预测 → 门槛 → 结论。')]);
	const k = a.kpi || {}, choice = a.choice || {}, pol = a.policy || {};
	const now = a.q_now == null ? null : Number(a.q_now);
	const required = now != null && a.gain_required_pct != null ? now * (1 + Number(a.gain_required_pct) / 100) : null;
	const chip = (label, value, wide) => E('div',{class:'c8o-chip' + (wide ? ' c8o-chip-main' : '')},[E('span',{},[label]), E('strong',{},[t(value)])]);
	const [actionLabel, actionTone] = actions[choice.action] || [choice.action || '—', 'neutral'];
	const rows = a.candidates || [];
	return E('ol',{class:'c8o-pipeline'},[
		stage(1,'测量','最近窗口的实测数据' + (a.t ? ' · ' + stamp(a.t) : ''),[E('div',{class:'c8o-chips'},[
			chip('当前质量', fixed(now), true),
			chip('信号分', fixed(k.sig)), chip('延迟 p50', unit(k.rtt50,' ms')), chip('延迟 p95', unit(k.rtt95,' ms')),
			chip('丢包', unit(k.loss,'%')), chip('掉线', unit(k.drops,' 次')), chip('故障', unit(k.fault,' 次')),
			chip('下载', unit(k.dl,' Mbps')), chip('RSRP', unit(k.rsrp,' dBm')), chip('SINR', unit(k.sinr,' dB')), chip('样本', unit(k.n,' 个'))]),
			a.current ? E('p',{class:'c8o-muted'},[words('当前小区 ' + (a.current.label || '—'),
				a.current.history_q != null ? '本时段历史 ' + fixed(a.current.history_q) + ' 分' : null,
				a.current.history_hours != null ? a.current.history_hours + ' 小时样本' : null)]) : '']),
		stage(2,'预测','每个候选：历史表现 vs 模型预测',[!rows.length ? E('p',{class:'c8o-muted'},'暂无候选小区') :
			E('div',{class:'c8o-scroll'},E('table',{class:'c8o-table c8o-predict'},[
				E('thead',{},E('tr',{},['小区','P(更好)','模型预测（均值 ± 标准差）','历史','可见 RSRP','断网'].map(h => E('th',{scope:'col'},[h])))),
				E('tbody',{},rows.map(c => E('tr',{class:c.current ? 'is-current' : ''},[
					E('td',{},[E('span',{class:'c8o-cell-label'},[t(c.label)]), c.current ? Kit.badge('当前','success') : '']),
					E('td',{},c.p_better == null ? [t(c.current ? '—' : null)] : [E('div',{class:'c8o-meter'},[
						E('div',{class:'c8o-bar', 'data-tone':pct(c.p_better) >= 70 ? 'success' : pct(c.p_better) >= 40 ? 'info' : 'neutral',
							'aria-hidden':'true'}, E('i',{style:'--value:' + pct(c.p_better)})),
						E('span',{},[pct(c.p_better) + '%'])])]),
					E('td',{},[rangeStrip(c, now, required), E('small',{class:'c8o-num'},[c.predicted_q == null ? '—' :
						fixed(c.predicted_q) + (c.predicted_sd != null ? ' ± ' + fixed(c.predicted_sd) : '')])]),
					E('td',{class:'c8o-num'},[t(fixed(c.history_q)), E('small',{class:'c8o-muted'},[c.history_hours != null ? c.history_hours + ' h' : ''])]),
					E('td',{class:'c8o-num'},[t(unit(c.visible_rsrp,' dBm'))]),
					E('td',{class:'c8o-num'},[t(c.outages)])
				])))
			])),
			E('p',{class:'c8o-legend'},[E('span',{class:'c8o-key c8o-key-band'}),'预测 ±1σ',E('span',{class:'c8o-key c8o-key-hist'}),'历史',
				E('span',{class:'c8o-key c8o-key-now'}),'当前质量',E('span',{class:'c8o-key c8o-key-need'}),'切换门槛'])]),
		stage(3,'门槛','切换之前必须通过的条件',[E('ul',{class:'c8o-gates'},[
			E('li',{'data-tone':'info'},['候选需比当前好 ≥ ' + t(a.gain_required_pct).textContent + '%' +
				(required != null ? '（预测 ≥ ' + required.toFixed(1) + ' 分）' : '')]),
			choice.confirmations ? E('li',{'data-tone':'info'},['连续确认 ' + choice.confirmations + '（避免一次波动就切换）']) : '',
			E('li',{'data-tone':choice.blocked ? 'warning' : 'success'},[choice.blocked ? '被拦下：' + choice.blocked : '没有拦截条件（勿扰时段、停留时间、暂停都已满足）'])])]),
		stage(4,'结论','最终动作与原因',[E('div',{class:'c8o-verdict-box', 'data-tone':actionTone},[
			E('div',{class:'c8o-verdict-head'},[Kit.badge(actionLabel, actionTone),
				choice.target_label ? E('strong',{},[choice.target_label]) : '',
				E('small',{class:'c8o-muted'},['来源：' + (sources[choice.source] || choice.source || '—')])]),
			E('p',{},[t(choice.reason)]),
			pol.explain ? E('small',{class:'c8o-muted'},[words(pol.source === 'cloud' ? '云端策略' + (pol.version ? ' v' + pol.version : '') : '本地策略',
				pol.explain)]) : ''])])
	]);
}
function modelView(m) {
	if (!m) return E('div',{class:'c8o-empty'},[E('strong',{},'判断模型尚未初始化'),
		E('p',{class:'c8o-muted'},'模型在路由器本地运行，需要先积累一段时间的样本。')]);
	const features = (m.features || []).filter(f => f && f.name != null).slice()
		.sort((a, b) => Math.abs(Number(b.weight)) - Math.abs(Number(a.weight)));
	const peak = Math.max(1e-9, ...features.map(f => Math.abs(Number(f.weight)) || 0));
	const explore = m.explore || {};
	const used = explore.budget ? Math.min(100, Math.round(100 * (explore.today || 0) / explore.budget)) : 0;
	return E('div',{class:'c8o-model'},[
		E('div',{class:'c8o-model-facts'},[
			E('p',{class:'c8o-model-kind'},[t(m.kind || m.name)]),
			E('dl',{class:'c8o-facts'},[
				E('div',{},[E('dt',{},'名称'), E('dd',{},[t(m.name)])]),
				E('div',{},[E('dt',{},'训练样本'), E('dd',{},[t(m.samples)])]),
				E('div',{},[E('dt',{},'最近更新'), E('dd',{},[t(m.updated ? C.time(m.updated) : null)])]),
				E('div',{},[E('dt',{},'残差标准差'), E('dd',{},[t(fixed(m.residual_sd, 2))])])]),
			E('div',{class:'c8o-explore'},[E('span',{},['今日探索 ' + (explore.today ?? 0) + ' / ' + (explore.budget ?? 0) + ' 次']),
				E('div',{class:'c8o-bar', 'data-tone':used >= 100 ? 'warning' : 'info', role:'progressbar', 'aria-label':'今日探索预算',
					'aria-valuemin':0, 'aria-valuemax':100, 'aria-valuenow':used}, E('i',{style:'--value:' + used}))]),
			E('p',{class:'c8o-note'},'模型完全在路由器上运行，不联网。探索 = 偶尔试一个不确定但可能更好的小区，每天有次数上限。')]),
		E('div',{class:'c8o-weights'},[
			E('div',{class:'c8o-weights-axis', 'aria-hidden':'true'},[E('span',{},'← 拉低预测质量'), E('span',{},'抬高预测质量 →')]),
			!features.length ? E('p',{class:'c8o-muted'},'暂无特征权重') :
			E('ul',{class:'c8o-weight-list', 'aria-label':'特征权重'}, features.map(f => {
				const w = Number(f.weight), size = Math.round(100 * Math.abs(w) / peak);
				return E('li',{'data-sign':w < 0 ? 'neg' : 'pos'},[
					E('span',{class:'c8o-weight-name'},[t(f.name)]),
					E('span',{class:'c8o-weight-bar', 'aria-hidden':'true'},[E('i',{style:'--size:' + size})]),
					E('span',{class:'c8o-num c8o-weight-value'},[Number.isFinite(w) ? (w > 0 ? '+' : '') + w.toFixed(2) : '—'])]);
			}))])
	]);
}
function exchangeView(x, open) {
	const key = x.t + ':' + x.kind;
	const usage = x.usage ? '输入 ' + (x.usage.input ?? 0) + ' / 输出 ' + (x.usage.output ?? 0) +
		(x.usage.cache_read ? ' / 缓存 ' + x.usage.cache_read : '') + ' token' : null;
	const sent = pretty(x.request) || '';
	const leaked = IDENTIFIER.test(sent);
	const node = E('details',{class:'c8o-exchange', 'data-key':key, 'data-ok':x.ok ? 'true' : 'false'},[
		E('summary',{},[
			E('time',{datetime:new Date(x.t * 1000).toISOString(), title:C.time(x.t)},[stamp(x.t)]),
			E('span',{class:'c8o-exchange-what'},[E('strong',{},[exchangeKinds[x.kind] || x.kind || '请求']),
				E('small',{class:'c8o-muted'},[words(x.mode === 'relay' ? '自建中转' : x.mode === 'direct' ? '直连模型' : x.mode,
					x.trigger ? '触发：' + x.trigger : null)])]),
			Kit.badge(x.ok ? '成功' : '失败', x.ok ? 'success' : 'danger'),
			E('span',{class:'c8o-num c8o-muted'},[x.latency_ms != null ? x.latency_ms + ' ms' : '—']),
			E('span',{class:'c8o-num c8o-muted c8o-exchange-usage'},[usage || ''])]),
		E('div',{class:'c8o-exchange-body'},[
			x.error ? E('p',{class:'c8o-exchange-error'},[x.error]) : '',
			x.request != null ? E('p',{class:'c8o-privacy-check', 'data-tone':leaked ? 'danger' : 'success'},[
				leaked ? '发现疑似卡号或 IMEI 的长数字，请检查发送内容。' : '已检查：发送内容中没有卡号、IMSI 或 IMEI 形式的数字。']) : '',
			E('div',{class:'c8o-codes'},[codeBlock('发送的数据', x.request, '小区为哈希代号'),
				codeBlock('返回的数据', x.response), codeBlock('模型原文', x.raw_text)])])]);
	node.open = !!open;
	return node;
}
/* ---------- 无线信道 ---------- */
function span(c) {
	const list = (c.channels || []).filter(v => v != null);
	return list.length > 1 ? list[0] + '–' + list[list.length - 1] : '';
}
// Interference bars, best-first as delivered; lower is better. The current channel is outlined, the best usable one filled.
function wifiRadioView(r, allowDfs) {
	const band = r.band === '5g' ? '5G' : r.band === '2g' ? '2.4G' : (r.band || r.radio);
	const rows = (r.candidates || []).slice();
	if (r.current && !rows.some(c => c.current || c.channel === r.current.channel)) rows.push({...r.current, current:true});
	// Unscanned DFS blocks score 0 only because nobody looked there; they are never the best pick.
	const best = rows.find(c => c.verified !== false && (!c.dfs || allowDfs));
	const peak = Math.max(1e-9, ...rows.map(c => Number(c.score) || 0));
	const stat = (label, value) => E('div',{},[E('dt',{},[label]), E('dd',{},[t(value)])]);
	return E('section',{class:'c8o-radio'},[
		E('div',{class:'c8o-radio-head'},[
			E('strong',{class:'c8o-radio-band'},[band]),
			E('span',{class:'c8o-radio-channel'},['信道 ' + (r.channel ?? '—')]),
			E('small',{class:'c8o-muted'},[words(r.width ? r.width + ' MHz' : null, r.configured === 'auto' ? '配置：自动' : r.configured ? '配置：' + r.configured : null)])]),
		E('dl',{class:'c8o-radio-stats'},[stat('生效地区', r.reg_country), stat('客户端', r.clients), stat('邻居 AP', r.neighbors),
			stat('上次扫描', r.last_scan ? stamp(r.last_scan) : null)]),
		r.error ? E('p',{class:'c8o-exchange-error'},[r.error]) : '',
		r.region_note ? E('p',{class:'c8o-exchange-error'},[r.region_note]) : '',
		r.dfs_note && !r.region_note ? E('small',{class:'c8o-muted'},[r.dfs_note]) : '',
		r.decision?.text ? E('p',{class:'c8o-radio-decision'},[r.decision.text]) : '',
		!rows.length ? E('p',{class:'c8o-muted'},'等待首次扫描') :
		E('ol',{class:'c8o-channels', 'aria-label':band + ' 候选信道干扰（越低越好）'}, rows.map(c => {
			const tags = [c.current ? Kit.badge('当前','info') : '', c === best ? Kit.badge('最佳','success') : '', c.dfs ? Kit.badge('DFS','warning') : '', c.verified === false ? Kit.badge('未扫描','neutral') : ''];
			return E('li',{class:[c.current ? 'is-current' : '', c === best ? 'is-best' : '', (c.dfs && !allowDfs) || c.verified === false ? 'is-blocked' : ''].join(' ').trim()},[
				E('span',{class:'c8o-channel-label'},[E('strong',{},[String(c.channel)]), E('small',{class:'c8o-muted'},[span(c)])]),
				E('span',{class:'c8o-channel-bar', 'aria-hidden':'true'}, E('i',{style:'--value:' + Math.round(100 * (Number(c.score) || 0) / peak)})),
				E('span',{class:'c8o-num c8o-channel-score'},[fixed(c.score) ?? '—']),
				E('span',{class:'c8o-channel-tags'}, tags.filter(Boolean)),
				E('span',{class:'c8o-visually-hidden'},[words(c.aps != null ? c.aps + ' 个重叠 AP' : null, c.busy != null ? '占用 ' + c.busy + '%' : null)])]);
		})),
		r.last_change ? E('small',{class:'c8o-muted'},['上次切换：' + stamp(r.last_change.t) + ' · ' + r.last_change.previous + ' → ' + r.last_change.channel + (r.last_change.method === 'cac' ? '（雷达检测）' : '') + (r.last_change.result === 'reverted' ? ' · 未生效' : r.last_change.result === 'ok' ? ' · 已生效' : '')]) : '',
		r.dfs_off_until ? E('small',{class:'c8o-muted'},['DFS 切换未生效，' + stamp(r.dfs_off_until) + ' 前不再使用 DFS']) : ''
	]);
}
function tabs(label, defs) {
	const buttons = [], panels = [];
	const list = E('div',{class:'c8o-tabs', role:'tablist', 'aria-label':label});
	function select(index, focus) {
		buttons.forEach((b, i) => {
			b.setAttribute('aria-selected', i === index ? 'true' : 'false');
			b.tabIndex = i === index ? 0 : -1;
			panels[i].hidden = i !== index;
		});
		if (focus) buttons[index].focus();
	}
	defs.forEach(([name, panel, badge], i) => {
		const tabId = nextId('tab'), panelId = nextId('panel');
		const button = E('button',{type:'button', role:'tab', id:tabId, 'aria-controls':panelId, class:'c8o-tab'},[name, badge || '']);
		button.addEventListener('click', () => select(i));
		button.addEventListener('keydown', event => {
			const last = defs.length - 1;
			const next = {ArrowRight:i === last ? 0 : i + 1, ArrowLeft:i === 0 ? last : i - 1, Home:0, End:last}[event.key];
			if (next == null) return;
			event.preventDefault();
			select(next, true);
		});
		buttons.push(button);
		panels.push(E('div',{role:'tabpanel', id:panelId, 'aria-labelledby':tabId, class:'c8o-tabpanel', tabindex:0}, panel));
		list.appendChild(button);
	});
	select(0);
	return [list, ...panels];
}

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,
	load() {
		return Promise.all([rpcStatus().catch(error => ({error:error.message, settings:{}, status:{}, log:[]})),
			rpcInsights().catch(error => ({error:error.message}))]);
	},
	render([initial, insights]) {
		styles();
		const writable = !!L.hasViewPermission();
		let s = initial.settings || {};

		/* ---------- monitoring ---------- */
		const stateBadge = E('div',{class:'c8o-state', 'aria-live':'polite'});
		const updated = E('small',{class:'c8o-muted'});
		const lockTitle = E('p',{class:'c8o-lock'});
		const lockOwner = E('span',{class:'c8o-owner'});
		const lockDetail = E('p',{class:'c8o-muted'});
		const decisionText = E('p',{class:'c8o-decision-text', 'aria-live':'polite'});
		const decisionTime = E('small',{class:'c8o-muted'});
		const trial = E('div',{class:'c8o-trial', hidden:true});
		const pause = E('p',{class:'c8o-pause', hidden:true});
		const quality = gauge('链路质量');
		const qualityWord = E('p',{class:'c8o-gauge-note'});
		const kpis = E('div',{class:'c8o-kpis'});
		const probeDetail = E('div',{class:'c8o-muted'});
		const policy = E('div',{class:'c8o-policy'});
		const candidates = E('div',{class:'c8o-candidates'});
		const timeline = E('ol',{class:'c8o-timeline'});
		const verdict = E('div',{class:'c8o-verdict', hidden:true});
		const analysisPanel = E('div',{class:'c8o-analysis'});
		const modelPanel = E('div');
		const exchangePanel = E('div',{class:'c8o-exchanges'});
		const exchangeCount = E('span',{class:'c8o-tab-count'},'0');
		const insightsNote = E('small',{class:'c8o-muted', 'aria-live':'polite'});
		const seen = {};
		const wifiOn = E('input',{type:'checkbox'}), wifiDfs = E('input',{type:'checkbox'});
		wifiOn.checked = !!(s.wifi_enabled ?? insights?.wifi?.enabled);
		wifiDfs.checked = !!(s.wifi_allow_dfs ?? insights?.wifi?.allow_dfs);
		wifiOn.disabled = wifiDfs.disabled = !writable;
		const wifiBody = E('div',{class:'c8o-radios'});
		let wifiData = insights?.wifi || null, wifiEnabled = wifiOn.checked, wifiDfsAllowed = wifiDfs.checked;
		const regions = [
			['CN','中国大陆','1–13','36–64、149–165'],
			['HK','中国香港','1–13','36–64、100–144、149–165'],
			['TW','中国台湾','1–13','36–64、100–144、149–165'],
			['JP','日本','1–13','36–64、100–144'],
			['SG','新加坡','1–13','36–64、100–144、149–165'],
			['US','美国','1–11','36–64、100–144、149–165'],
			['GB','英国','1–13','36–64、100–144、149–165'],
			['DE','德国','1–13','36–64、100–140、149–165']
		];
		const configuredRegions = [...new Set((wifiData?.radios || []).map(r => r.country))];
		const initialCountry = configuredRegions.length === 1 && regions.some(([code]) => code === configuredRegions[0]) ? configuredRegions[0] : '';
		const country = select([['','选择安装地区'], ...regions.map(([code,name]) => [code,name + ' (' + code + ')'])], initialCountry);
		country.setAttribute('aria-label','国家或地区');
		country.disabled = !writable;
		const channelHint = E('small',{class:'c8o-muted','aria-live':'polite'});
		function updateChannels() {
			const region = regions.find(row => row[0] === country.value);
			channelHint.textContent = region ? '2.4 GHz：' + region[2] + ' · 5 GHz：' + region[3] +
				'（常用 20 MHz 主信道；实际候选取决于带宽、驱动和 DFS）' : '选择国家或地区以查看参考信道。';
		}
		country.addEventListener('change',updateChannels);
		updateChannels();
		const countryAction = Kit.action('应用地区并重启无线', async () => {
			if (!country.value) throw new Error('请先选择安装地区');
			await checked(rpcCommand('wifi_country',country.value));
			Kit.notice('已设为 ' + country.value + '，无线恢复后将重新扫描。','success');
		},{disabled:!writable, kind:'apply', busyLabel:'设置中…', confirm:{message:'地区变更的射频将从自动信道启动，连接会短暂中断。',
			acceptLabel:'继续', cancelLabel:'取消'}});
		const diagBox = E('div',{class:'c8o-diag'});
		const wifiDiag = Kit.action('诊断信息', async () => {
			const result = await checked(rpcCommand('diagnose'));
			const area = E('textarea',{readonly:true, rows:14, spellcheck:'false', style:'width:100%;font-family:monospace;font-size:12px'},
				[result.text || '']);
			const copy = Kit.action('复制', async () => {
				area.select();
				try { await navigator.clipboard.writeText(area.value); } catch (e) { document.execCommand('copy'); }
				Kit.notice('已复制。','success');
			});
			diagBox.replaceChildren(E('small',{class:'c8o-muted'},'不含密码，MAC 已隐去'), area, E('div',{class:'c8o-actions'},[copy]));
		},{disabled:!writable, busyLabel:'收集中…'});
		function showWifi() {
			const radios = wifiData?.radios || [];
			wifiBody.replaceChildren(...(!wifiEnabled ? [E('div',{class:'c8o-empty'},[E('strong',{},'无线信道优化未启用'),
				E('p',{class:'c8o-muted'},'启用后自动避开拥挤信道，客户端不掉线。')])] :
				!radios.length ? [E('div',{class:'c8o-empty'},[E('strong',{},wifiData?.scanning ? '正在扫描…' : '等待首次扫描')])] :
				[...(wifiData?.scanning ? [E('p',{class:'c8o-muted','aria-live':'polite'},
					'正在扫描（' + stamp(wifiData.scanning) + ' 开始，约半分钟）…')] : []),
				...radios.map(r => wifiRadioView(r, wifiDfsAllowed))]));
		}

		// Re-render a panel only when its data changed, so open exchanges and text selections survive polling.
		function showInsights(data) {
			if (!data || data.error) {
				insightsNote.textContent = data?.error ? '分析数据读取失败：' + data.error : '';
				return;
			}
			insightsNote.textContent = data.analysis?.t ? '分析于 ' + stamp(data.analysis.t) : '';
			const sig = {a:JSON.stringify(data.analysis ?? null), m:JSON.stringify(data.model ?? null), x:JSON.stringify(data.exchanges ?? [])};
			if (sig.a !== seen.a) {
				analysisPanel.replaceChildren(analysisView(data.analysis));
				const best = (data.analysis?.candidates || []).filter(c => !c.current && c.p_better != null)
					.sort((a, b) => b.p_better - a.p_better)[0];
				verdict.hidden = !best;
				if (best) {
					const p = pct(best.p_better);
					verdict.setAttribute('data-tone', p >= 70 ? 'success' : p >= 40 ? 'info' : 'neutral');
					verdict.replaceChildren(E('span',{class:'c8o-eyebrow'},'判断模型'),
						E('p',{},['判断模型：' + best.label + ' 更好的概率 ' + p + '%']),
						E('div',{class:'c8o-bar', 'aria-hidden':'true', 'data-tone':p >= 70 ? 'success' : p >= 40 ? 'info' : 'neutral'},
							E('i',{style:'--value:' + p})));
				}
			}
			if (sig.m !== seen.m) modelPanel.replaceChildren(modelView(data.model));
			const w = JSON.stringify(data.wifi ?? null);
			if (w !== seen.w) { seen.w = w; wifiData = data.wifi || null; showWifi(); }
			if (sig.x !== seen.x) {
				const open = new Set([...exchangePanel.querySelectorAll('details[open]')].map(d => d.dataset.key));
				const list = data.exchanges || [];
				exchangeCount.textContent = String(list.length);
				exchangePanel.replaceChildren(
					E('p',{class:'c8o-note c8o-privacy'},'小区以加盐哈希代号（形如 c:3f9a1b）发送，请求中不含 SIM 卡号、IMSI、IMEI 和短信。下面是最近 ' +
						list.length + ' 次请求的原始内容（只保存在内存，最多 20 条）。'),
					...(list.length ? list.map(x => exchangeView(x, open.has(x.t + ':' + x.kind))) : [E('div',{class:'c8o-empty'},[
						E('strong',{},'还没有云端交互'),
						E('p',{class:'c8o-muted'},'启用「模型与云端」或点“测试连接”后，每次发送和返回的数据都会记录在这里。')])]));
			}
			Object.assign(seen, sig);
		}

		function kpi(label, value, tone) {
			return E('div',{class:'c8o-kpi', 'data-tone':tone || 'neutral'},[E('span',{},[label]), E('strong',{},[t(value)])]);
		}
		function row(label, value) { return E('div',{},[E('dt',{},[label]), E('dd',{},[t(value)])]); }
		function show(data) {
			if (data.error) {
				stateBadge.replaceChildren(Kit.badge('状态读取失败','danger'));
				updated.textContent = data.error;
				return;
			}
			const st = data.status || {};
			const k = st.kpi || {}, serving = st.serving || {}, config = st.config || {};
			const pol = st.policy || {}, cloud = st.cloud || {};
			stateBadge.replaceChildren(Kit.badge(st.state || '等待优化服务启动',
				st.mode === 'auto' ? 'success' : st.mode === 'suggest' ? 'info' : 'neutral'));
			updated.textContent = st.observed ? '更新于 ' + stamp(st.observed) : '尚未采样';
			lockTitle.textContent = config.label || '自动选网';
			lockOwner.textContent = owners[config.owner] ? '来自' + owners[config.owner] : '';
			lockOwner.hidden = !owners[config.owner];
			lockDetail.textContent = words('服务小区 ' + (serving.label || '—'), serving.tech,
				serving.band != null ? 'Band ' + serving.band : null, serving.ca ? 'CA ' + serving.ca : null);
			decisionText.textContent = st.decision?.text || '暂无判断，采样满一个周期后给出';
			decisionTime.textContent = st.decision?.t > 1e9 ? stamp(st.decision.t) : '';

			if (st.trial) {
				const total = st.trial.phase === 'observe' ? 180 : 1080;
				const pct = Math.min(100, Math.round(100 * (st.trial.elapsed || 0) / total));
				trial.hidden = false;
				trial.replaceChildren(
					E('div',{class:'c8o-trial-head'},[Kit.badge(st.trial.phase === 'observe' ? '观察中' : '评估中','info'),
						E('strong',{},['试运行 ' + (st.trial.target || '—')]),
						E('small',{class:'c8o-muted'},[clockOf(st.trial.elapsed) + ' / ' + clockOf(total)])]),
					E('div',{class:'c8o-bar', role:'progressbar', 'aria-label':'试运行进度', 'aria-valuemin':0,
						'aria-valuemax':100, 'aria-valuenow':pct}, E('i',{style:'--value:' + pct})),
					E('small',{class:'c8o-muted'},[words(st.trial.reason, st.trial.previous ? '变差会回退到 ' + st.trial.previous : null)]));
			} else {
				trial.hidden = true;
				trial.replaceChildren();
			}
			pause.hidden = !st.pause_until;
			pause.textContent = st.pause_until ? '自动优化已暂停至 ' + C.time(st.pause_until) : '';

			const q = k.q == null ? null : Number(k.q);
			const word = q == null ? '' : q >= 70 ? '优' : q >= 50 ? '良' : q >= 30 ? '中' : '差';
			quality.set(q, q == null ? null : Math.round(q) + ' 分，' + word);
			qualityWord.textContent = q == null ? '等待足够的采样' : '本时段 ' + word + (k.n ? ' · ' + k.n + ' 个样本' : '');
			kpis.replaceChildren(
				kpi('SINR', unit(serving.sinr,' dB'), Kit.quality(serving.sinr,{good:13, fair:5, poor:0})),
				kpi('RSRP', unit(serving.rsrp,' dBm'), Kit.quality(serving.rsrp,{good:-90, fair:-105, poor:-115})),
				kpi('延迟 p95', unit(k.rtt95,' ms'), k.rtt95 == null ? null : Kit.quality(-k.rtt95,{good:-80, fair:-150, poor:-300})),
				kpi('评分用丢包', unit(k.loss,'%'), k.loss == null ? null : Kit.quality(-k.loss,{good:-.5, fair:-2, poor:-5})),
				kpi('今日切换', (st.switches_today ?? 0) + ' 次'),
				kpi('掉线', unit(k.drops,' 次'), k.drops ? 'warning' : null));
			probeDetail.replaceChildren();
			if (k.raw_loss != null) {
				probeDetail.append(E('p',{},'近 15 分钟 Ping 原始丢包率 ' + k.raw_loss + '%'),
					...Object.entries(k.targets || {}).map(([ip, [sent, received]]) =>
						E('div',{},ip + '　收到 ' + received + ' / ' + sent + ' 包')),
					E('p',{},'同轮另外两个目标均收到全部 3 包时，单个目标的丢包只记录，不影响评分。'));
			}
			const cloudLabel = cloud.enabled ? (cloud.mode === 'relay' ? '自建中转' : '直连模型') : '未启用';
			policy.replaceChildren(
				E('dl',{class:'c8o-facts'},[
					row('策略来源', pol.source === 'cloud' ? '云端策略' + (pol.version ? ' v' + pol.version : '') : '本地规则'),
					pol.source === 'cloud' && pol.expires ? row('有效至', C.time(pol.expires)) : '',
					row('云端决策', cloudLabel),
					row('模型', cloud.model),
					row('今日调用', (cloud.calls_today ?? 0) + ' 次')
				]),
				pol.explain ? E('blockquote',{class:'c8o-explain'},[pol.explain]) : '',
				cloud.note ? E('p',{class:'c8o-muted'},[cloud.note]) : '');

			const rows = st.candidates || [];
			candidates.replaceChildren(!rows.length ? E('div',{class:'c8o-empty'},[
				E('strong',{},'还没有可比较的小区'),
				E('p',{class:'c8o-muted'},'保持“只建议”模式运行一段时间，优化器会记录每个小区在各时段的表现。')]) :
				E('div',{class:'c8o-scroll'},E('table',{class:'c8o-table'},[
					E('thead',{},E('tr',{},['小区','本时段历史质量','样本小时','断网','当前'].map(h => E('th',{scope:'col'},[h])))),
					E('tbody',{},rows.map(c => E('tr',{class:c.current ? 'is-current' : ''},[
						E('td',{},[t(c.label)]),
						E('td',{},c.q == null ? [t(null)] : [E('div',{class:'c8o-meter'},[
							E('div',{class:'c8o-bar', 'data-tone':tone(c.q), 'aria-hidden':'true'},E('i',{style:'--value:' + c.q})),
							E('span',{},[String(Math.round(c.q))])])]),
						E('td',{class:'c8o-num'},[t(c.hours)]), E('td',{class:'c8o-num'},[t(c.outages)]),
						E('td',{},[c.current ? Kit.badge('当前','success') : ''])
					])))
				])));
			const log = data.log || [];
			timeline.replaceChildren(...(log.length ? log.map(e => {
				const [label, color] = kinds[e.kind] || [e.kind, 'neutral'];
				return E('li',{'data-tone':color},[
					E('time',{datetime:new Date(e.t * 1000).toISOString(), title:C.time(e.t)},[stamp(e.t)]),
					E('div',{},[Kit.badge(label, color), E('p',{},[t(e.msg)])])]);
			}) : [E('li',{class:'c8o-empty'},[E('p',{class:'c8o-muted'},'暂无记录：切换、回退和建议都会出现在这里')])]));
		}
		show(initial);
		showWifi();
		showInsights(insights);
		poll.add(async () => {
			const [status, next] = await Promise.all([rpcStatus().catch(error => ({error:error.message})),
				rpcInsights().catch(error => ({error:error.message}))]);
			show(status);
			showInsights(next);
		},10);

		const release = Kit.action('恢复自动选网并暂停 24 小时', async () => {
			await checked(rpcCommand('release'));
			Kit.notice('已提交，几秒内生效。','success');
		},{disabled:!writable, kind:'danger', busyLabel:'正在处理…', confirm:{
			message:'会解除当前的小区锁定并暂停自动优化 24 小时，网络可能短暂中断。', acceptLabel:'继续操作', cancelLabel:'取消'}});
		const wifiScan = Kit.action('立即扫描', async () => {
			await checked(rpcCommand('wifi_scan'));
			Kit.notice('已开始扫描，约半分钟后出结果。','success');
		},{disabled:!writable, busyLabel:'扫描中…'});
		const wifiSave = Kit.action('保存无线设置', async () => {
			const result = await checked(rpcWifi(wifiOn.checked, wifiDfs.checked));
			wifiEnabled = !!(result.settings?.wifi_enabled ?? wifiOn.checked);
			wifiDfsAllowed = !!(result.settings?.wifi_allow_dfs ?? wifiDfs.checked);
			showWifi();
			Kit.notice('无线设置已保存。','success');
		},{disabled:!writable, kind:'apply', busyLabel:'保存中…'});
		const resume = Kit.action('恢复自动优化', async () => {
			await checked(rpcCommand('resume'));
			Kit.notice('已恢复自动优化。','success');
		},{disabled:!writable});
		const speed = Kit.action('立即测速', async () => {
			const result = await checked(rpcCommand('speedtest'));
			Kit.notice(result.mbps != null ? '下载 ' + result.mbps + ' Mbps' : '测速已排队，结果会写入决策日志。','success');
		},{disabled:!writable, busyLabel:'测速中…'});

		/* ---------- settings ---------- */
		const mode = segmented('工作模式','c8o-mode', modes, s.mode || 'off');
		const decision = numberInput(s.decision_minutes ?? 5, 1, 30);
		const dwell = numberInput(s.min_dwell_minutes ?? 45, 10, 720);
		const gain = numberInput(s.gain_percent ?? 15, 5, 100);
		const quiet = textInput(s.quiet_hours,{placeholder:'例如 23-07', pattern:'([01][0-9]|2[0-3])-([01][0-9]|2[0-4])'});
		const speedUrl = textInput(s.speedtest_url,{type:'url', placeholder:'https://…/100MB.bin'});
		const speedMb = numberInput(s.speedtest_daily_mb ?? 300, 0, 2048);

		const cloud = checkbox(s.cloud_enabled);
		const cloudMode = segmented('接入方式','c8o-cloud-mode', cloudModes,
			['direct','relay'].includes(s.cloud_mode) ? s.cloud_mode : s.cloud_url ? 'relay' : 'direct');
		const savedProtocol = protocols.some(([v]) => v === s.provider_protocol) ? s.provider_protocol : 'openai_chat_completions';
		const preset = select([['','请选择提供商'], ...presets.map(([v, l]) => [v, l])], '');
		const protocol = select(protocols, savedProtocol);
		const baseUrl = textInput(s.provider_base_url,{type:'url', placeholder:'https://…/v1'});
		const apiKey = E('input',{type:'password', class:'cbi-input-text', autocomplete:'new-password', spellcheck:'false'});
		const clearKey = checkbox(false);
		const model = textInput(s.provider_model,{placeholder:'先获取模型列表，或直接输入模型名称', autocomplete:'off'});
		const picker = E('select',{class:'cbi-input-select'});
		const pickerNote = E('small',{class:'c8o-hint', 'aria-live':'polite'});
		const jsonMode = select(jsonModes, jsonModes.some(([v]) => v === s.provider_json_mode) ? s.provider_json_mode : 'prompt');
		const effort = select(efforts, efforts.some(([v]) => v === s.provider_effort) ? s.provider_effort : '');
		const cloudUrl = textInput(s.cloud_url,{type:'url', placeholder:'https://relay.example.com/decide'});
		const token = E('input',{type:'password', class:'cbi-input-text', autocomplete:'new-password'});
		const clearToken = checkbox(false);
		const testResult = E('div',{class:'c8o-result', role:'status', 'aria-live':'polite', hidden:true});
		const summary = E('p',{class:'c8o-provider', 'aria-live':'polite'});

		const controls = [...mode.inputs, decision, dwell, gain, quiet, speedUrl, speedMb, cloud, ...cloudMode.inputs,
			preset, protocol, baseUrl, apiKey, clearKey, model, picker, jsonMode, effort, cloudUrl, token, clearToken];
		for (const control of controls) control.disabled = !writable;

		function detectPreset() {
			const url = normalUrl(baseUrl.value);
			const hit = presets.find(([v,,, u]) => u && normalUrl(u) === url);
			preset.value = hit ? hit[0] : url ? 'custom' : '';
		}
		detectPreset();

		const keyField = field('API 密钥', apiKey, '只写入路由器，不会回显；留空表示保留已保存的密钥', true);
		const clearKeyField = field('清除已保存的密钥', clearKey);
		const tokenField = field('中转令牌', token, '由你的中转服务签发；留空表示保留', true);
		const clearTokenField = field('清除已保存的令牌', clearToken);
		const pickerField = field('可用模型', picker, null, true);
		pickerField.append(pickerNote);
		pickerField.hidden = true;
		function secrets() {
			apiKey.placeholder = s.provider_api_key_configured ? '已保存；留空保留' : '粘贴 API Key';
			token.placeholder = s.cloud_token_configured ? '已保存；留空保留' : '中转令牌';
			clearKeyField.hidden = !s.provider_api_key_configured;
			clearTokenField.hidden = !s.cloud_token_configured;
		}
		secrets();

		const cloudBody = E('div',{class:'c8o-stackform'});
		const directBody = E('div',{class:'c8o-fields'});
		const relayBody = E('div',{class:'c8o-fields'});
		function layout() {
			cloudBody.hidden = !cloud.checked;
			directBody.hidden = cloudMode.value !== 'direct';
			relayBody.hidden = cloudMode.value !== 'relay';
			const name = presets.find(([v]) => v === preset.value)?.[1];
			summary.replaceChildren(...(!cloud.checked ? [Kit.badge('未启用','neutral'), t('只用本地规则决策')] :
				cloudMode.value === 'relay' ? [Kit.badge('自建中转','info'), t(cloudUrl.value.trim() ? originOf(cloudUrl.value.trim()) || cloudUrl.value.trim() : '未填写中转地址')] :
				[Kit.badge(name || '未选择提供商', name ? 'info' : 'warning'), t(model.value.trim() || '未选择模型')]));
		}

		// A saved key must never be replayed to a different host than the one it was saved for.
		function keyFor(url) {
			const typed = apiKey.value.trim();
			if (typed || clearKey.checked || !s.provider_api_key_configured) return clearKey.checked ? '' : typed;
			const saved = originOf(s.provider_base_url);
			if (saved && originOf(url) !== saved)
				throw new Error('接口地址已换到其他服务，请重新填写 API 密钥（已保存的密钥不会发往新地址）');
			return '';
		}
		function endpoint() {
			const url = baseUrl.value.trim();
			if (!/^https?:$/.test((() => { try { return new URL(url).protocol; } catch (e) { return ''; } })()))
				throw new Error('请填写有效的接口地址，例如 https://api.example.com/v1');
			return url;
		}
		function requireModel() {
			const name = model.value.trim();
			if (!name) throw new Error('请先填写或选择模型');
			return name;
		}

		const fetchModels = Kit.action('获取模型列表', async () => {
			const url = endpoint();
			const result = await checked(rpcModels(protocol.value, url, keyFor(url)));
			const list = (result.models || []).filter(m => m && m.id);
			picker.replaceChildren(E('option',{value:''},['— 从列表选择（共 ' + list.length + ' 个）—']),
				...list.map(m => E('option',{value:m.id},[m.name && m.name !== m.id ? m.name + '（' + m.id + '）' : m.id])));
			picker.value = list.some(m => m.id === model.value.trim()) ? model.value.trim() : '';
			pickerField.hidden = !list.length;
			pickerNote.textContent = result.truncated ? '列表较长，只显示了前一部分；找不到可直接手动输入。' : '';
			if (!list.length) Kit.notice('该服务没有返回模型列表，请手动输入模型名称。','warning');
		},{disabled:!writable, busyLabel:'获取中…'});
		const testModel = Kit.action('测试连接', async () => {
			const url = endpoint(), name = requireModel(), key = keyFor(url);
			testResult.hidden = false;
			testResult.setAttribute('data-tone','neutral');
			testResult.replaceChildren(E('p',{},'正在用当前填写的配置发送一次样例决策…'));
			try {
				const r = await checked(rpcTest(protocol.value, url, name, key, jsonMode.value, effort.value));
				const p = r.policy || {}, u = r.usage || {};
				const slots = (p.slots || []).map(x => x.hours + ' ' + (x.prefer || []).map(v => v === 'unlock' ? '自动选网' : v).join(' > '));
				testResult.setAttribute('data-tone','success');
				testResult.replaceChildren(
					E('div',{class:'c8o-result-head'},[Kit.badge('连接成功','success'),
						E('strong',{},[r.latency_ms != null ? r.latency_ms + ' ms' : '']), E('small',{class:'c8o-muted'},[name])]),
					E('p',{},['样例决策：', E('q',{},[p.explain || '（模型未给出说明）'])]),
					E('small',{class:'c8o-muted'},[words(p.ttl_min ? '策略有效 ' + p.ttl_min + ' 分钟' : null, slots.join('；'),
						u.input != null ? 'token 输入 ' + u.input + ' / 输出 ' + (u.output ?? 0) + (u.cache_read ? ' / 缓存 ' + u.cache_read : '') : null)]));
			} catch (error) {
				testResult.setAttribute('data-tone','danger');
				testResult.replaceChildren(E('div',{class:'c8o-result-head'},[Kit.badge('连接失败','danger')]),
					E('p',{},[error.message || String(error)]));
			}
		},{disabled:!writable, busyLabel:'测试中…'});

		preset.addEventListener('change', () => {
			const hit = presets.find(([v]) => v === preset.value);
			if (!hit) return;
			protocol.value = hit[2];
			if (hit[3]) baseUrl.value = hit[3];
			else if (presets.some(([,,, u]) => u && normalUrl(u) === normalUrl(baseUrl.value))) baseUrl.value = '';
			pickerField.hidden = true;
			testResult.hidden = true;
			if (!hit[3]) baseUrl.focus();
		});
		baseUrl.addEventListener('input', () => { detectPreset(); pickerField.hidden = true; });
		picker.addEventListener('change', () => {
			if (!picker.value) return;
			model.value = picker.value;
			model.dispatchEvent(new Event('input',{bubbles:true}));
		});

		directBody.append(
			field('提供商', preset, '选择后自动填入协议和接口地址，仍可修改'),
			field('接口协议', protocol),
			field('接口地址', baseUrl, null, true),
			keyField, clearKeyField,
			E('div',{class:'c8o-inline c8o-wide'},[field('模型', model), fetchModels]),
			pickerField,
			E('div',{class:'c8o-test c8o-wide'},[testModel,
				E('small',{class:'c8o-hint'},'用当前填写（尚未保存）的配置跑一次样例决策，会消耗少量 token。')]),
			E('div',{class:'c8o-wide'},testResult),
			E('details',{class:'c8o-advanced c8o-wide'},[E('summary',{},'高级选项'),
				E('div',{class:'c8o-fields'},[
					field('JSON 约束方式', jsonMode, '服务不支持结构化输出时选“提示词约束”'),
					field('推理强度', effort, '仅对支持推理强度的模型生效')])]));
		relayBody.append(field('中转地址（HTTPS）', cloudUrl, '中转服务负责调用模型，路由器不保存模型密钥', true),
			tokenField, clearTokenField);
		cloudBody.append(cloudMode.node, directBody, relayBody);

		function group(title, intro, body) {
			return E('section',{class:'c8o-group'},[E('div',{class:'c8o-group-intro'},[E('h4',{},[title]), ...intro]),
				E('div',{class:'c8o-group-body'}, body)]);
		}

		const dirty = E('p',{class:'c8o-dirty', 'aria-live':'polite'});
		const form = E('div',{class:'c8o-settings-body'});
		const snapshot = () => JSON.stringify(controls.map(c => c.type === 'checkbox' || c.type === 'radio' ? c.checked : c.value));
		let clean = snapshot();
		function markDirty() {
			layout();
			const changed = snapshot() !== clean;
			dirty.setAttribute('data-dirty', changed ? 'true' : 'false');
			dirty.textContent = !writable ? '只读账号：可以查看，不能修改' : changed ? '有未保存的修改' : '设置与路由器一致';
		}
		form.addEventListener('input', markDirty);
		form.addEventListener('change', markDirty);

		const save = Kit.action('保存优化设置', async () => {
			if (!quiet.reportValidity()) throw new Error('勿扰时段格式为 23-07');
			if (speedUrl.value.trim() && !speedUrl.reportValidity()) throw new Error('测速下载地址无效');
			const values = [mode.value, integer(decision,'决策周期'), integer(dwell,'最短停留'), integer(gain,'切换所需收益'),
				quiet.value.trim(), speedUrl.value.trim(), integer(speedMb,'每日测速流量上限')];
			if (cloud.checked && cloudMode.value === 'relay' && !/^https:\/\//.test(cloudUrl.value.trim()))
				throw new Error('请填写以 https:// 开头的中转地址');
			let key = apiKey.value.trim();
			if (cloud.checked && cloudMode.value === 'direct') {
				key = keyFor(endpoint());
				requireModel();
			}
			const result = await checked(rpcSave(...values, cloud.checked, cloudMode.value, cloudUrl.value.trim(),
				token.value.trim(), clearToken.checked, protocol.value, baseUrl.value.trim(), model.value.trim(),
				key, clearKey.checked, jsonMode.value, effort.value));
			s = Object.assign({}, s, result.settings || {});
			apiKey.value = token.value = '';
			clearKey.checked = clearToken.checked = false;
			secrets();
			clean = snapshot();
			markDirty();
			Kit.notice('优化设置已保存。','success');
		},{disabled:!writable, kind:'apply', busyLabel:'保存中…'});

		form.append(
			group('运行策略',[E('p',{class:'c8o-muted'},'优化器多久判断一次、切换需要多大把握。'),
				E('p',{class:'c8o-note'},'采样只保存在内存，统计表每 24 小时写一次闪存，正常关机时再写一次。')],
				[mode.node, E('div',{class:'c8o-fields'},[
					field('决策周期（分钟）', decision, '每隔多久评估一次，1–30'),
					field('切换后最短停留（分钟）', dwell, '切换后至少保持多久，10–720'),
					field('切换所需收益（%）', gain, '候选小区要好多少才切换，5–100'),
					field('勿扰时段', quiet, '这段时间不主动切换，留空不限制')])]),
			group('主动测速',[E('p',{class:'c8o-muted'},'空闲时下载一段文件测真实速度，作为候选小区的参考。会消耗流量。')],
				[E('div',{class:'c8o-fields'},[
					field('测速下载地址', speedUrl, '可下载的大文件地址；留空则不主动测速', true),
					field('每日测速流量上限（MiB）', speedMb, '0 表示不测速，最多 2048')])]),
			group('模型与云端',[E('p',{class:'c8o-muted'},'可选。让大模型按历史统计给出分时段策略；云端不可用时自动退回本地规则。'),
				summary,
				E('p',{class:'c8o-note c8o-privacy'},'只发送加盐哈希后的小区代号和统计数据，不上传卡号、IMEI 和短信。API 密钥只保存在路由器上，页面不会回显。')],
				[field('启用云端决策', cloud), cloudBody]));
		markDirty();

		return Kit.panel(E('div',{class:'c8-panel c8o-page'},[
			E('div',{class:'c8o-pagehead'},[E('h2',{},'智能优化'),
				E('p',{class:'c8o-muted'},'学习每个小区在不同时段的表现，自动锁定更好的小区；每次切换先试运行，变差自动回退。')]),
			E('div',{class:'c8o-grid'},[
				E('div',{class:'c8o-col c8o-col-main'},[
					card('c8o-hero','',[
						E('div',{class:'c8o-hero-top'},[E('span',{class:'c8o-eyebrow'},'当前锁定'), stateBadge]),
						E('div',{class:'c8o-lockrow'},[lockTitle, lockOwner]),
						lockDetail,
						E('div',{class:'c8o-decision'},[E('span',{class:'c8o-eyebrow'},'最近判断'), decisionText, decisionTime]),
						verdict, trial, pause,
						E('div',{class:'c8o-actions'},[resume, speed, release]),
						E('div',{class:'c8o-hero-foot'},[updated,
							E('small',{class:'c8o-muted'},'在“网络锁定”页手动改锁定后，自动优化暂停 24 小时。')])
					]),
					card('c8o-cand','候选小区',[candidates], E('small',{class:'c8o-muted'},'质量按当前时段的历史统计'))
				]),
				E('div',{class:'c8o-col c8o-col-side'},[
					card('c8o-quality','链路质量',[quality.node, qualityWord, kpis, probeDetail]),
					card('c8o-source','决策来源',[policy])
				]),
				card('c8o-insights','数据与分析',tabs('数据与分析',[['本地分析', analysisPanel], ['判断模型', modelPanel],
					['云端交互', exchangePanel, exchangeCount]]), insightsNote),
				card('c8o-wifi','无线信道',[
					E('div',{class:'c8o-wifi-bar'},[
						E('div',{class:'c8o-field'},[Kit.field('启用无线信道优化', wifiOn)]),
						E('div',{class:'c8o-field'},[Kit.field('允许 DFS 信道', wifiDfs)]),
						E('div',{class:'c8o-actions'},[wifiSave, wifiScan, Kit.field('国家或地区', country), countryAction, wifiDiag])]),
					channelHint, wifiBody, diagBox,
					E('p',{class:'c8o-note'},'每 30 分钟扫描，干扰降 30% 以上才换；每个频段 6 小时最多换一次，跟随上方工作模式。')],
					E('small',{class:'c8o-muted'},'干扰分越低越好')),
				card('c8o-log','决策日志',[timeline], E('small',{class:'c8o-muted'},'最新在上')),
				E('section',{class:'c8o-card c8o-settings'},[
					E('div',{class:'c8o-card-head'},[E('h3',{},'优化设置'),
						E('small',{class:'c8o-muted'},'修改后点底部“保存优化设置”生效')]),
					form,
					E('div',{class:'c8o-savebar'},[dirty, save])
				])
			])
		]));
	}
});
