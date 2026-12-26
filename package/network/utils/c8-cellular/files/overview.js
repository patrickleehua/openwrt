'use strict';
'require view';
'require rpc';
'require poll';
'require c8cell.dashboard as C';
'require cellular.ui-kit as Kit';

const extras = rpc.declare({object:'c8.cellular', method:'extrasStatus', reject:true, nobatch:true});
const counters = rpc.declare({object:'c8.cellular', method:'linkCounters', reject:true, nobatch:true});
const liveSignal = rpc.declare({object:'c8.cellular', method:'liveSignal', reject:true, nobatch:true});
const systemStatus = rpc.declare({object:'c8.cellular', method:'dashboardSystem', reject:true, nobatch:true});
const identityStatus = rpc.declare({object:'c8.cellular', method:'modemIdentity', reject:true, nobatch:true});

function refreshInterval() {
	return typeof C.pollInterval === 'function' ? L.resolveDefault(C.pollInterval(),10) : Promise.resolve(10);
}

function total(pair) {
	return Number.isFinite(pair?.rx) && Number.isFinite(pair?.tx) ? pair.rx + pair.tx : null;
}

function rates(previous, current) {
	if (!previous || current.ifindex !== previous.ifindex || current.active !== previous.active ||
	    current.uptime < previous.uptime || current.rx < previous.rx || current.tx < previous.tx) return null;
	const elapsed = current.sampled - previous.sampled;
	if (!(elapsed > 0 && elapsed <= 5)) return null;
	return {rx:(current.rx - previous.rx) / elapsed, tx:(current.tx - previous.tx) / elapsed};
}

function rateView() {
	const directions = {rx:'下行速率',tx:'上行速率'};
	const nodes = {}, history = {rx:[],tx:[]};
	const element = E('div',{class:'c8-home-rates'},Object.entries(directions).map(([key,label]) => {
		const value = E('strong',{},'—');
		const chart = E('canvas',{'aria-hidden':'true',width:400,height:48});
		nodes[key] = {value,chart};
		return E('div',{class:'c8-home-rate c8-home-rate-'+key},[value,E('span',{},label),chart]);
	}));
	function update(next) {
		for (const key of Object.keys(nodes)) {
			const points = history[key];
			if (next) points.push(next[key]); else points.length = 0;
			if (points.length > 40) points.shift();
		}
		const peak = Math.max(1,...history.rx,...history.tx);
		for (const [key,{value,chart}] of Object.entries(nodes)) {
			value.textContent = next ? C.bytes(next[key])+'/s' : '—';
			const ctx = chart.getContext('2d');
			ctx.clearRect(0,0,400,48);
			if (history[key].length < 2) continue;
			const color = getComputedStyle(value).color;
			ctx.beginPath();
			const points = history[key].map((point,i) => [i*400/39,46-point/peak*43]);
			ctx.moveTo(...points[0]);
			for (let i = 1; i < points.length; i++) {
				const [x0,y0] = points[i-1], [x1,y1] = points[i], middle = (x0+x1)/2;
				ctx.bezierCurveTo(middle,y0,middle,y1,x1,y1);
			}
			ctx.strokeStyle = color;
			ctx.lineWidth = 2;
			ctx.stroke();
			ctx.lineTo((history[key].length-1)*400/39,48);
			ctx.lineTo(0,48);
			const fill = ctx.createLinearGradient(0,0,0,48);
			fill.addColorStop(0,color);
			fill.addColorStop(1,'transparent');
			ctx.fillStyle = fill;
			ctx.globalAlpha = .25;
			ctx.fill();
			ctx.globalAlpha = 1;
		}
	}
	return {element,update};
}

// Bearer AMBR arrives in kbit/s from AT+CGEQOSRDP / AT+C5GQOSRDP.
function rate(kbps) {
	if (kbps == null) return null;
	return (kbps / 1000).toLocaleString(undefined,{maximumFractionDigits:1, useGrouping:false})+' Mbps';
}
function ambr(qos) {
	if (!qos || (qos.dl_ambr_kbps == null && qos.ul_ambr_kbps == null)) return null;
	return (rate(qos.dl_ambr_kbps) || '—')+' / '+(rate(qos.ul_ambr_kbps) || '—');
}
function definitions(pairs) {
	return E('dl',{class:'c8-home-facts'},pairs.map(([label,value]) =>
		E('div',{},[E('dt',{},C.text(label)),E('dd',{},C.text(value))])));
}

function duration(seconds) {
	const minutes = Math.floor(seconds / 60);
	if (!minutes) return Math.floor(seconds)+' 秒';
	const hours = Math.floor(minutes / 60);
	return (hours ? hours+' 小时 ' : '')+(minutes % 60)+' 分';
}

function signalHero(sample, system) {
	const signal = sample.state === 'registered' && !sample.error ? sample.signal || {} : {};
	const states = {waiting:'正在采集',off:'模组已关闭',dialing:'正在拨号',searching:'正在搜网',
		unregistered:'尚未注册',limited:'受限服务',denied:'注册被拒绝',busy:'模组正忙',
		sim:C.simStates[sample.sim] || 'SIM 未就绪',stale:'等待信号更新'};
	const rat = {'NR5G-SA':'5G SA','NR5G-NSA':'5G NSA','LTE':'4G LTE'}[signal.technology];
	const band = signal.band ? (signal.technology?.includes('NR') ? 'n' : 'B')+signal.band : null;
	const quality = !Number.isFinite(signal.rsrp) ? null : signal.rsrp >= -90 ? ['优秀',4] :
		signal.rsrp >= -100 ? ['良好',3] : signal.rsrp >= -110 ? ['一般',2] : ['较弱',1];
	const sampled = sample.observed ? new Date(sample.observed*1000).toLocaleTimeString('zh-CN',{hour12:false}) : '';
	const details = [band,
		signal.pci != null ? 'PCI '+signal.pci : '', signal.channel != null ? 'ARFCN '+signal.channel : ''].filter(Boolean);
	return E('section',{class:'c8-home-hero'},[
		E('div',{},[
			E('div',{class:'c8-home-identity'},[E('i',{class:rat ? 'online' : ''}),E('strong',{},'C8-660'),
				system.uptime == null ? '' : C.text('已运行 '+duration(system.uptime))]),
			E('h2',{},[C.text(rat || states[sample.state] || '暂未读到信号'),quality ? E('span',{class:'c8-signal-bars','aria-label':'RSRP '+quality[0]},
				[1,2,3,4].map(level => E('i',{class:level <= quality[1] ? 'on' : ''}))) : '']),
			signal.operator ? E('p',{},C.text(C.operators?.[signal.operator] || signal.operator)) : '',
			details.length ? E('p',{},C.text(details.join(' · '))) : '',
			signal.tac || signal.cell_id ? E('small',{},C.text([signal.tac && 'TAC '+signal.tac,signal.cell_id && 'Cell ID '+signal.cell_id].filter(Boolean))) : ''
		]),
		E('div',{class:'c8-home-signal'},[
			E('strong',{},C.text(signal.rsrp)),E('span',{},' RSRP (dBm)'),
			E('div',{},[
				quality ? Kit.badge('强度'+quality[0],quality[1] >= 3 ? 'success' : 'warning') : '',
				signal.rsrq != null ? Kit.badge('RSRQ '+signal.rsrq+' dB','neutral') : '',
				signal.sinr != null ? Kit.badge('SINR '+signal.sinr+' dB','neutral') : ''
			]),
			sampled ? E('small',{},(sample.delayed ? '上次采样 ' : '采样 ')+sampled+(sample.delayed ? ' · 更新中' : '')) : ''
		])
	]);
}

function registration(lines) {
	const labels = ['未注册','已注册','正在搜索','注册被拒绝','未知','漫游已注册'];
	return (lines || []).map(line => {
		const match = /^(NR|LTE)\s+\d+,(\d+)/.exec(line);
		return match && labels[match[2]] ? match[1]+' '+labels[match[2]] : line;
	});
}

function systemView(system, cpu) {
	const memory = system.memory || {}, storage = system.storage || {};
	const percent = (used,capacity) => Number.isFinite(used) && capacity > 0 ? Math.round(100*used/capacity) : null;
	return [
		E('div',{class:'c8-home-sensors'},(system.sensors || []).filter(row => Number.isFinite(row.value)).map(row =>
			Kit.badge(row.name+' '+row.value+' °C','neutral'))),
		E('div',{class:'c8-home-system'},[
			['CPU 占用',cpu],['内存',percent(memory.MemTotal-memory.MemAvailable,memory.MemTotal)],
			['存储',percent(storage.used,storage.total)]
		].map(([label,value]) => E('div',{},[E('strong',{},C.text(value == null ? null : value+'%')),E('span',{},label),
			value == null ? '' : E('progress',{value,max:100,'aria-label':label})]))),
		definitions([['LAN 地址',system.lan],['无线 AP',(system.access_points || []).map(ap =>
			(ap.ssid || '无线网络')+' · '+(ap.up ? '运行中' : '未运行')+(ap.hidden ? ' · 隐藏 SSID' : ''))]]),
		E('h4',{},'DHCP 租约'),
		system.leases?.length ? E('div',{class:'c8-home-leases'},system.leases.map(row => E('div',{},[
			E('strong',{},C.text(row.host || row.address)),E('small',{},C.text([row.address,row.mac])),
			E('small',{},C.text(row.expires ? C.time(row.expires) : '永久租约'))
		]))) : E('p',{},'当前没有可显示的 DHCP 租约')
	];
}

function neighboursView(s) {
	const rows = s.neighbours || [];
	const fields = ['technology','pci','channel','rsrp','rsrq'];
	const canStage = L.hasViewPermission();
	return Kit.card('邻区',[
		s.stale ? E('p',{},'显示上次可用的邻区数据') : '',
		rows.length ? E('div',{class:'c8-home-table'},[E('table',{class:'table'},[
			E('thead',{},[E('tr',{},['制式','PCI','信道','RSRP (dBm)','RSRQ (dB)',...(canStage ? ['操作'] : [])].map(name => E('th',{scope:'col'},name)))]),
			E('tbody',{},rows.map(row => E('tr',{},[...fields.map(key => E('td',{},C.text(row[key]))),
				...(canStage ? [E('td',{},E('a',{href:L.url('admin/cellular/locks')+'#cell='+[row.technology === 'LTE' ? 'LTE' : 'NR5G',row.channel,row.pci].join(',')},'选用此小区'))] : [])
			])))
		])]) : E('p',{},s.neighbours_available ? '当前没有可解析的邻区' : '暂未读到邻区数据'),
		s.neighbours_unparsed ? E('p',{},'模组还返回了未识别的邻区格式，可在网络锁定页查看原始数据。') : '',
		E('a',{href:L.url('admin/cellular/locks')},'打开网络锁定')
	]);
}

function identityView() {
	const info = E('div',{role:'status'});
	let details = null, slot, request = 0;
	const action = Kit.action('卡号信息',async () => {
		if (details) {
			details = null;
			info.replaceChildren();
			action.setAttribute('aria-expanded','false');
			return;
		}
		const revision = ++request;
		const value = await identityStatus();
		if (revision !== request) return;
		if (value.error) throw new Error(value.error);
		details = value;
		info.replaceChildren(definitions([['模组 IMEI',value.imei],['IMSI',value.imsi],['ICCID',value.iccid]]));
		action.setAttribute('aria-expanded','true');
	});
	action.setAttribute('aria-expanded','false');
	return {element:E('div',{},L.hasViewPermission() ? [action,info] : []), update(active) {
		if (slot === active) return;
		slot = active;
		request++;
		details = null;
		info.replaceChildren();
		action.setAttribute('aria-expanded','false');
	}};
}

function dashboard(s, extra, live, system, cpu, identity) {
	const usage = extra.usage || {};
	return [
		Kit.card('链路与流量',[
			live.element,
			E('div',{class:'c8-home-usage'},[['接口累计接收',s.traffic?.rx],['接口累计发送',s.traffic?.tx],
				['今日已用',usage.daily_used ?? total(usage.today)],['本计费周期',usage.used ?? total(usage)]].map(([label,value]) =>
				E('div',{},[E('strong',{},C.text(C.bytes(value))),E('span',{},label)]))),
			usage.error || extra.error ? E('p',{},C.text(usage.error || extra.error)) : '',
			definitions([['数据接口',s.l3_device],['会话时长',s.up && s.uptime != null ? duration(s.uptime) : null],
				['IPv4',s.ipv4],['IPv6',s.ipv6],['APN（配置）',s.apn || '自动'],['PLMN',s.operator],
				[(s.qos?.kind || 'QCI / 5QI') + (s.qos?.source === 'nas' ? '（网络下发）' : s.qos?.defined ? '（配置值）' : ''),s.qos?.value ?? (s.qos ? '当前会话未返回等级' : null)],['AMBR 下/上',ambr(s.qos)],
				['DNS',s.dns],['网络注册',registration(s.registration)]])
		]),
		Kit.card('设备、局域网与 SIM',[E('div',{class:'c8-home-device'},[
			E('div',{},systemView(system,cpu)),E('div',{},[definitions([['模组',[s.vendor,s.model]],['基带版本',s.revision],
			['当前卡槽',C.slots[s.active] || s.active],['SIM 状态',C.simStates[s.sim] || s.sim],
			['模组温度',s.temperature_c != null ? s.temperature_c+' °C' : null],['拨号状态',s.link_action],
			...(s.errors?.length ? [['拨号错误',s.errors.map(e => e.code || e)]] : [])
		]),identity.element])
		])]),
		neighboursView(s)
	];
}

return view.extend({
	load() {
		return Promise.all([L.resolveDefault(C.status(),{stale:true}),L.resolveDefault(extras(),{error:'流量数据暂不可用'}),
			refreshInterval(),L.resolveDefault(systemStatus(),{})]);
	},
	render([status,extra,interval,system]) {
		C.styles();
		if (!document.getElementById('c8-home-styles'))
			document.head.appendChild(E('link',{id:'c8-home-styles',rel:'stylesheet',href:L.resource('c8cell/home.css')}));
		const live = rateView();
		const identity = identityView();
		let cpu = null;
		let previous = null;
		function render() {
			identity.update(status.active);
			body.replaceChildren(...dashboard(status,extra,live,system,cpu,identity));
		}
		const body = E('div',{});
		const hero = E('div',{},signalHero({state:'waiting'},system));
		let last = {state:'waiting'}, receivedAt = performance.now(), lastStamp, nextPoll, ageTimer, generation = 0;
		let rendered = '';
		function paintSignal(sample) {
			if (!hero.isConnected) return;
			const key = JSON.stringify([sample.state,sample.sim,sample.signal,sample.delayed,Math.floor(system.uptime/60)]);
			const node = hero.querySelector('.c8-home-signal small');
			if (key !== rendered) {
				hero.replaceChildren(signalHero(sample,system));
				rendered = key;
			} else if (node && sample.observed && !sample.delayed) {
				node.textContent = '采样 '+new Date(sample.observed*1000).toLocaleTimeString('zh-CN',{hour12:false});
			}
		}
		function showAge() {
			clearTimeout(ageTimer);
			if (!last || !hero.isConnected) return;
			const age = performance.now() - receivedAt;
			if (age >= 15000) {
				last = null;
				paintSignal({state:'stale'});
				return;
			}
			paintSignal(age >= 5000 && last.state === 'registered' ? {...last,delayed:true} : last);
			ageTimer = setTimeout(showAge,(age < 5000 ? 5000 : 15000) - age);
		}
		async function refreshSignal() {
			if (!hero.isConnected || document.hidden) return;
			const token = ++generation;
			const start = performance.now();
			let deadline;
			const sample = await Promise.race([
				liveSignal().catch(() => null),
				new Promise(resolve => { deadline = setTimeout(() => resolve(null),6000); })
			]);
			clearTimeout(deadline);
			if (token !== generation || !hero.isConnected || document.hidden) return;
			const valid = sample?.state === 'registered' && !sample.error &&
				Number.isFinite(sample.signal?.rsrp) && Number.isFinite(sample.observed);
			if (valid) {
				// A repeated cached reading must not extend its own lifetime.
				const stamp = sample.sampled ?? sample.observed;
				if (stamp !== lastStamp) {
					lastStamp = stamp;
					last = sample;
					receivedAt = performance.now();
					showAge();
				}
			} else if (!sample?.error && ['off','dialing','searching','unregistered','limited','denied','sim'].includes(sample?.state)) {
				last = {state:sample.state,sim:sample.sim};
				receivedAt = performance.now();
				showAge();
			}
			nextPoll = setTimeout(refreshSignal,Math.max(350,1500 - (performance.now() - start)));
		}
		function visibility() {
			++generation;
			clearTimeout(nextPoll);
			clearTimeout(ageTimer);
			if (!hero.isConnected) return document.removeEventListener('visibilitychange',visibility);
			if (!document.hidden) {
				showAge();
				refreshSignal();
			}
		}
		document.addEventListener('visibilitychange',visibility);
		nextPoll = setTimeout(visibility,0);
		render();
		poll.add(async () => {
			const [next,usage,sys] = await Promise.all([
				C.status().catch(() => ({...status,stale:true})),
				extras().catch(() => ({...extra,error:'流量刷新失败，保留上次数据'})),
				systemStatus().catch(() => ({}))
			]);
			const ticks = sys.cpu_total - system.cpu_total, idle = sys.cpu_idle - system.cpu_idle;
			cpu = ticks > 0 && idle >= 0 && idle <= ticks ? Math.round(100*(ticks-idle)/ticks) : null;
			system = sys;
			status = next;
			extra = usage;
			render();
		},interval);
		const sample = async () => {
			if (!body.isConnected) {
				document.removeEventListener('visibilitychange',visibility);
				clearTimeout(nextPoll);
				clearTimeout(ageTimer);
				poll.remove(sample);
				return;
			}
			if (document.hidden) { previous = null; return; }
			const current = await counters().catch(() => ({}));
			current.active = status.active;
			const valid = total(current) != null && Number.isFinite(current.sampled);
			live.update(valid ? rates(previous,current) : null);
			previous = valid ? current : null;
		};
		poll.add(sample,1);
		return Kit.panel(E('div',{class:'c8-home'},[hero,body]));
	},
	handleSave:null, handleSaveApply:null, handleReset:null
});
