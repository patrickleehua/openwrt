'use strict';
'require view';
'require rpc';
'require poll';
'require baseclass';
'require c8cell.dashboard as C';
'require c8cell.traffic as Traffic';
'require c8cell.adapter as Adapter';
'require cellular.ui-kit as Kit';

const methods = {};
for (const [method, params] of Object.entries({
	nat6Status: [], setNat6: ['enabled'],
	settings: [], extrasStatus: [], platformInfo: [],
	modemIdentity: [], setModemField: ['field','previous','value'],
	save: ['slot','apn','pdp','internal_count','auto_switch','quota_mib','cycle_day'],
	saveProfile: ['slot','apn','pdp','auth','username','password'],
	saveTrafficPolicy: ['mode','warn','daily_cut','cycle_cut'], editTrafficUsage: ['operation','bytes','cycle','mode'],
	saveTrafficPlan: ['name','daily_quota_mib','quota_mib','cycle_day'],
	pin: ['pin'], redial: [], redialStatus: [], power: ['enabled'], radio: ['mode','roam','lte','nr','nsa'], cellLock: ['technology','pci','channel','scs','band'],
	cells: ['scan'], scanStatus: [], radioReadback: [], resetRadio: [], setCellPersistence: ['enabled'], smsList: [], smsArchives: ['mailbox'], smsSend: ['number','message','request_id'], smsDelete: ['index','token'],
	smsDeleteBatch: ['items'], smsClearLocal: ['mailbox'],
	saveFailover: ['failover','probe'],
	saveNotifications: ['notify_enabled','webhook','clear_webhook','notify_network','notify_quota','forward'],
	forwardSettings: [], queueForwardTest: [], clearForwardLog: [],
	diagnostics: []
})) methods[method] = rpc.declare({object: 'c8.cellular', method, params, reject:true, nobatch:true});

async function call(name, ...args) {
	const value = await methods[name](...args);
	if (value.error) throw new Error(value.error);
	return value;
}
async function readRedialJob() {
	const job = await methods.redialStatus() || {};
	if (job.error && !job.state) throw new Error(job.error);
	return job;
}
function notice(message, type) { Kit.notice(message, type); }
function confirmRisk(title, message) {
	return Kit.confirm({title,message,acceptLabel:'继续操作',cancelLabel:'取消'});
}
function btn(label, callback, write, risk, disabled) {
	return Kit.action(label, callback, {
		disabled: disabled ? () => (write && !L.hasViewPermission()) || disabled() : !!write && !L.hasViewPermission(),
		busyLabel: '正在处理…',
		kind: risk ? 'danger' : write ? 'apply' : 'normal',
		confirm: risk ? {title:label,message:risk,acceptLabel:'继续操作',cancelLabel:'取消'} : undefined
	});
}
function select(pairs, value) {
	const el = E('select', {}, pairs.map(([v,t]) => E('option',{value:v},C.text(t))));
	el.value = value;
	return el;
}
function input(value, attrs) { return E('input', Object.assign({class:'cbi-input-text', value}, attrs)); }
function check(value) { const el = E('input', {type:'checkbox'}); el.checked = !!value; return el; }
function integer(el) {
	if (!el.reportValidity() || !Number.isInteger(el.valueAsNumber)) throw new Error('请填写有效整数');
	return el.valueAsNumber;
}
function countInput(value, min, max) { return input(value, {type:'number', min, max, step:1, required:true}); }
const field = Kit.field;
function controls(...children) { return E('div', {class:'c8-controls'}, children); }
function table(headings, rows) {
	return E('div',{class:'c8-scroll'}, E('table',{class:'table'},[
		E('thead',{}, E('tr',{},headings.map(h => E('th',{scope:'col'},C.text(h))))),
		E('tbody',{}, rows.map(row => E('tr',{},row.map(v => E('td',{},v instanceof Node ? [v] : C.text(v))))))
	]));
}
function detail(label, element) { return E('details', {}, [E('summary',{},C.text(label)), element]); }
function downloadJSON(name, value) {
	const blob = new Blob([JSON.stringify(value,null,2)], {type:'application/json'});
	const url = URL.createObjectURL(blob), a = E('a',{href:url,download:name});
	document.body.appendChild(a); a.click(); a.remove();
	window.setTimeout(() => URL.revokeObjectURL(url),1000);
}
function simPage(cfg, initialStatus, initialRedial, section) {
	const device = section === 'device';
	const count = select([['0','仅外置'],['1','一张内置卡'],['2','两张内置卡']], String(cfg.internal_count));
	const slot = select(Object.entries(C.slots).slice(0, cfg.internal_count + 1), cfg.slot);
	const auto = check(cfg.auto_switch);
	count.onchange = () => {
		const prev = slot.value;
		slot.replaceChildren(...Object.entries(C.slots).slice(0, Number(count.value)+1).map(([v,t]) => E('option',{value:v},C.text(t))));
		if (Array.from(slot.options).some(o => o.value === prev)) slot.value = prev;
	};
	const current = E('div',{class:'c8-metrics'}), progress = E('p', {'role':'status'});
	let redialJob = initialRedial || {}, redialRequest = false, revision = 0, profileRevision = 0;
	const redialBlocked = () => redialRequest || ['queued','running'].includes(redialJob.state);
	const redial = btn('立即重拨', async () => {
		redialRequest = true;
		revision++;
		try {
			const job = await call('redial');
			redialJob = job;
		} finally {
			redialRequest = false;
			revision++;
			showRedial(redialJob);
		}
	},true,'将断开当前蜂窝连接，重新拨号并检查是否拿到 IP 地址。通过蜂窝远程管理时，页面可能暂时掉线。',redialBlocked);
	function updateStatus(status) {
		const slotName = C.slots[status.active] || '未知';
		const savedName = C.slots[cfg.slot] || '未知';
		const connected = status.enabled === false ? '模组已关闭' : status.up ? '已连接' : status.pending ? '正在拨号' : '未连接';
		current.replaceChildren(...[
			Kit.metric('正在使用',slotName,{detail:C.simStates[status.sim] || status.sim}),
			Kit.metric('下次优先',savedName,{detail:status.stale ? '状态待更新' : '已保存配置'}),
			Kit.metric('蜂窝连接',connected,{detail:status.link_action || status.technology,tone:status.up ? 'success' : 'neutral'})
		]);
	}
	async function refreshSettings() {
		const before = profileRevision;
		const saved = await call('settings');
		if (before === profileRevision) {
			cfg.slot = saved.slot;
			cfg.profiles = saved.profiles;
		}
	}
	function showRedial(job = {}) {
		const labels = {idle:'',queued:'重拨已排队',running:'正在重拨并检查地址',done:'重拨成功',failed:'重拨失败'};
		const families = [job.ipv4 ? 'IPv4' : '',job.ipv6 ? 'IPv6' : ''].filter(Boolean);
		const text = [labels[job.state],C.slots[job.slot],families.join(' / '),job.error].filter(Boolean).join(' · ');
		if (progress.textContent !== text) progress.textContent = text;
		if (!redial.hasAttribute('aria-busy')) redial.disabled = !L.hasViewPermission() || redialBlocked();
	}
	async function refreshRedial() {
		const before = revision;
		try {
			const job = await readRedialJob();
			if (!redialRequest && before === revision) {
				redialJob = job;
				showRedial(job);
			}
		} catch (e) {
			if (!redialRequest && before === revision) progress.textContent = '重拨状态暂不可用：'+e.message;
		}
	}
	updateStatus(initialStatus);
	showRedial(initialRedial);
	const operations = device ? Kit.card('连接操作', [
		controls(redial,btn('开启模组',async () => { await call('power',true); notice('已开启蜂窝模组。'); },true),
		btn('关闭模组',async () => {
			await call('power',false); notice('已关闭蜂窝模组。');
		},true,'关闭模组会断开蜂窝连接，并保留关闭状态到下次开机。')),progress]) : null;
	const profile = device ? null : Kit.card('SIM 卡槽与拨号策略', [
		field('已安装卡槽',count),
		field('首选卡槽',slot),
		field('持续掉线时自动切卡',auto),
		controls(btn('应用卡槽与拨号设置', async () => {
			const latest = await call('settings');
			const target = slot.value;
			const saved = latest.profiles[target] || {};
			const name = saved.apn || '';
			const type = saved.pdp || 'ipv4v6';
			const dialChanged = target !== latest.slot;
			if (dialChanged && !await confirmRisk('应用卡槽与拨号设置','更改首选卡槽、APN 或 IP 类型可能暂时中断蜂窝连接。拨号验证失败时会恢复原卡及配置。')) return;
			profileRevision++;
			let result;
			try {
				result = await call('save',target,name,type,Number(count.value),auto.checked,-1,-1);
			} finally { profileRevision++; }
			if (result.pending) notice('正在验证目标卡拨号。获取地址后保存，180 秒内失败将回退。');
			else {
				cfg.profiles[target] = {apn:name,pdp:type};
				cfg.slot = target;
				notice('设置已保存。');
			}
		}, true))], '切换只会在目标 SIM 成功拨号后保存；失败会自动恢复原卡和原配置。');
	return {
		updateStatus, refreshRedial, refreshSettings,
		element:E('div',{class:'c8-form'},[Kit.card('实际与首选卡槽',[current]),operations,profile].filter(Boolean))
	};
}
function simProfiles(cfg, initial) {
	let status = initial;
	const cards = Object.entries(C.slots).slice(0,cfg.internal_count+1).map(([slot,label]) => {
		const profile = cfg.profiles[slot] || {};
		const apn = input(profile.apn || '',{maxlength:100,placeholder:'自动'});
		const pdp = select([['ipv4v6','IPv4 / IPv6'],['ip','IPv4'],['ipv6','IPv6']],profile.pdp || 'ipv4v6');
		const observed = E('p',{'role':'status'});
		const auth = select([['inherit','继承接口配置'],['none','无认证'],['pap','PAP'],['chap','CHAP'],['both','PAP / CHAP']],profile.auth || 'inherit');
		const username = input('',{maxlength:128,autocomplete:'off',placeholder:'留空保留原值'});
		const password = input('',{type:'password',maxlength:128,autocomplete:'new-password',placeholder:'留空保留原值'});
		const credentials = E('div',{},[field('认证用户名',username),field('认证密码',password)]);
		auth.onchange = () => { credentials.hidden = ['none','inherit'].includes(auth.value); };
		auth.onchange();
		const save = btn('保存拨号配置',async () => {
			const name = apn.value.trim();
			if (!/^[A-Za-z0-9._-]{0,100}$/.test(name)) throw new Error('APN 仅可包含字母、数字、点、下划线和连字符');
			if (!await confirmRisk('保存拨号配置','如果这张卡正在使用，修改后将重新拨号。验证失败会恢复之前的配置。')) return;
			const result = await call('saveProfile',slot,name,pdp.value,auth.value,credentials.hidden ? '' : username.value,credentials.hidden ? '' : password.value);
			username.value = password.value = '';
			notice(result.pending ? '正在验证目标卡拨号。' : '拨号配置已保存。');
		},true);
		return {slot,observed,element:Kit.card(label,[observed,field('本卡 APN',apn),field('本卡地址类型',pdp),field('QMI 拨号认证',auth),credentials,controls(save)])};
	});
	const pin = input('',{type:'password',maxlength:8,inputmode:'numeric',autocomplete:'off'});
	const unlock = Kit.card('当前 SIM 解锁',[field('当前 SIM 的 PIN',pin),controls(btn('提交一次 PIN',async () => {
		if (!/^\d{4,8}$/.test(pin.value)) throw new Error('PIN 需为 4–8 位数字');
		const value = pin.value;
		pin.value = '';
		await call('pin',value);
		notice('PIN 已提交。');
	},true,'错误的 PIN 会消耗 SIM 的剩余尝试次数。',() => status.stale || status.sim !== 'SIM PIN'))]);
	function updateStatus(next) {
		status = next;
		for (const {slot,observed} of cards) {
			const record = status.slot_states?.[slot];
			observed.textContent = [status.active === slot ? '正在使用' : '',cfg.slot === slot ? '开机首选' : '',
				C.simStates[record?.sim] || record?.sim || '尚未探测',record?.observed ? C.time(record.observed) : '',
				status.stale ? '状态待更新' : ''].filter(Boolean).join(' · ');
		}
		unlock.hidden = status.stale || status.sim !== 'SIM PIN';
		unlock.querySelector('button').disabled = unlock.hidden || !L.hasViewPermission();
	}
	updateStatus(initial);
	return {updateStatus,refreshSettings:async () => { cfg.slot = (await call('settings')).slot; },
		element:E('div',{class:'c8-form'},[...cards.map(card => card.element),unlock])};
}
function scanResult(job) {
	if (!job || !job.state || job.state === 'idle') return '尚无扫描结果';
	if (job.error) return String(job.error);
	if (['queued','running','pending','starting'].includes(job.state)) return '扫描中，请稍候…';
	return job.state === 'done' ? (job.rows?.length ? '扫描完成 · '+job.rows.length+' 个小区' :
		job.cells?.length ? '扫描完成 · 模组响应格式未识别' : '扫描完成，未发现小区') : String(job.state);
}
function radioPage(currentStatus) {
	const mode = select([['','保持当前'],['auto','自动'],['lte','仅 LTE'],['sa','5G SA'],['nsa','5G NSA']], '');
	const roam = select([['','保持当前'],['0','关闭'],['1','开启']], '');
	const lte = input('',{placeholder:'例如 1:3:8'}), nr = input('',{placeholder:'例如 41:78'}), nsa = input('',{placeholder:'例如 41:78'});
	const bandReadbacks = E('div');
	const lockState = E('div',{'aria-live':'polite'}), persistence = E('div');
	const prefNames = {lte_band:'LTE 频段',nr5g_band:'NR SA 频段',nsa_nr5g_band:'NR NSA 频段',
		mode_pref:'网络模式',nr5g_disable_mode:'NR 模式',lte:'LTE 小区锁',nr:'NR 小区锁',data_roaming:'数据漫游'};
	function paintLocks(locks = {}) {
		lockState.replaceChildren(...[['lte','LTE'],['nr','5G NR']].map(([rat,name]) => {
			const cells = locks[rat];
			const label = !Array.isArray(cells) ? '未获取' : !cells.length ? '自动选择' :
				cells.map(row => 'PCI '+row.pci+' · 信道 '+row.channel+(row.band ? ' · n'+row.band+' · '+row.scs+' kHz' : '')).join(' / ');
			return E('p',{},C.text(name+' 小区锁定：'+label));
		}));
	}
	paintLocks();
	function reportLock(result, action) {
		paintLocks(result.locks);
		notice(result.verified ? action+'已由模组回读确认。' : action+'指令已下发，回读未确认，请重新读取模组设置。',
			result.verified ? undefined : 'warning');
	}
	function paintBands(state) {
		paintLocks(state.locks);
		const flags = state.persistence;
		persistence.replaceChildren(...(Array.isArray(flags) ? [
			E('p',{},C.text('重启后保留小区锁定：LTE '+(flags[0] ? '开启' : '关闭')+' · NR '+(flags[1] ? '开启' : '关闭'))),
			controls(...[[true,'保留锁定'],[false,'取消保留']].map(([enabled,label]) => btn(label,async () => {
				const res = await call('setCellPersistence',enabled);
				await readSettings();
				notice(res.verified ? '重启保留设置已确认。' : '重启保留设置回读未确认。',res.verified ? undefined : 'warning');
			},true,'将修改 LTE 和 NR 小区锁定在模组重启后的保留方式。',() => flags.every(flag => flag === enabled))))
		] : []));
		const groups = [['LTE', 'lte_band',lte],['NR SA','nr5g_band',nr],['NR NSA','nsa_nr5g_band',nsa]];
		bandReadbacks.replaceChildren(E('p',{},C.text(['模组当前模式',state.mode_pref,state.nr5g_disable_mode != null ? 'NR 限制 '+state.nr5g_disable_mode : '',
			state.data_roaming != null ? '漫游'+(state.data_roaming === '0' ? '开启' : '关闭') : ''])),
			...groups.map(([label,key,control]) => {
				const current = (state[key] || '').split(':').filter(band => /^[1-9]\d{0,2}$/.test(band));
				const bands = [...new Set([...current,...(state.band_options?.[key] || '').split(':').filter(Boolean)])].sort((a,b) => a-b);
				const selection = new Set(control.value.split(':').filter(Boolean));
				return E('section',{},[
					E('p',{},C.text(label+' 当前：'+(current.join('、') || '未获取'))),
					controls(...bands.map(band => {
						const chip = btn((key === 'lte_band' ? 'B' : 'n')+band,() => {
							const next = new Set(control.value.split(':').filter(value => /^\d+$/.test(value)));
							if (next.has(band)) next.delete(band); else next.add(band);
							control.value = bands.filter(value => next.has(value)).join(':');
							paintBands(state);
						},false,undefined,() => !L.hasViewPermission());
						chip.setAttribute('aria-pressed',String(selection.has(band)));
						return chip;
					}),
					btn('恢复 '+label+' 原始列表',() => { control.value = 'restore'; paintBands(state); },false,undefined,() => !L.hasViewPermission()))
				]);
			}));
	}
	const nearby = E('div'), scan = E('p', {'role':'status'}), found = E('div');
	const tech = select([['lte','LTE'],['nr','5G NR']], 'lte');
	const pci = countInput('',0,503), channel = countInput('',0,262143), band = countInput('',1,512);
	const scs = select([['','请选择'],...['15','30','60','120','240'].map(v => [v,v+' kHz'])], '');
	const modeButtons = E('div',{class:'c8-controls',role:'group','aria-label':'网络模式快速选择'});
	const modes = [['auto','自动'],['lte','仅 LTE'],['sa','5G SA'],['nsa','5G NSA']];
	function paintModeButtons() {
		modeButtons.replaceChildren(...[['','保持当前'],...modes].map(([value,label]) => {
			const selected = mode.value === value;
			const button = E('button',{type:'button',disabled:!L.hasViewPermission() || null,class:'btn '+(selected ? 'cbi-button-apply' : 'cbi-button-neutral'),
				'aria-pressed':selected ? 'true' : 'false'},C.text(label));
			button.addEventListener('click',() => { mode.value = value; paintModeButtons(); });
			return button;
		}));
	}
	mode.addEventListener('change',paintModeButtons);
	paintModeButtons();
	const scsField = field('子载波间隔', scs), bandField = field('NR 频段', band);
	tech.onchange = () => {
		const nrMode = tech.value === 'nr';
		scsField.hidden = bandField.hidden = !nrMode;
		pci.max = nrMode ? 1007 : 503;
		channel.max = nrMode ? 3279165 : 262143;
	};
	tech.onchange();
	let neighbours = null, scanJob = null, scanKey = '';
	const cellKey = row => [row.technology,row.channel,row.pci].join(':');
	function stageCell(row) {
		tech.value = row.technology === 'LTE' ? 'lte' : 'nr';
		tech.onchange();
		pci.value = row.pci;
		channel.value = row.channel;
		const serving = (currentStatus().signals || []).find(signal => signal.pci === row.pci &&
			signal.channel === row.channel && signal.technology === 'NR5G-SA' && !currentStatus().stale);
		band.value = tech.value === 'nr' ? row.band || serving?.band || '' : '';
		scs.value = tech.value === 'nr' ? String(row.scs || serving?.scs || '') : '';
	}
	function cellPicker(host, isScan) {
		let picked = '', rows = [], raw = [];
		const order = select([['rsrp','信号：强到弱'],['channel','信道：低到高'],['pci','PCI：低到高']],'rsrp');
		order.setAttribute('aria-label',isScan ? '扫描结果排序' : '邻区排序');
		order.onchange = draw;
		function draw() {
			rows.sort((a,b) => {
				const signal = (b.rsrp ?? -Infinity) - (a.rsrp ?? -Infinity);
				return (order.value === 'rsrp' ? signal : a[order.value]-b[order.value]) || a.channel-b.channel || a.pci-b.pci;
			});
			const action = btn(isScan ? '应用所选小区' : '应用所选邻区',() => {
				const selected = rows.find(row => cellKey(row) === picked);
				if (!selected) return;
				stageCell(selected);
				manual.open = true;
				if (tech.value === 'lte' || (band.value && scs.value)) submit.click();
				else {
					notice('请核对 NR 频段并选择子载波间隔，再点击锁定小区。');
					(band.value ? scs : band).focus();
				}
			},true,undefined,() => !picked);
			const rendered = rows.map(row => {
				const key = cellKey(row);
				const radio = E('input',{type:'radio',name:isScan ? 'c8-scanned-cell' : 'c8-neighbour-cell',
					'aria-label':(isScan ? '选择 ' : '选择邻区 ')+row.technology+' PCI '+row.pci+' 信道 '+row.channel});
				radio.checked = picked === key;
				radio.disabled = !L.hasViewPermission();
				radio.onchange = () => { picked = key; action.disabled = false; };
				return [radio,row.technology,...(isScan ? [row.operators?.join(' / ')] : []),row.pci,row.channel,row.rsrp,row.rsrq];
			});
			host.replaceChildren(...(rows.length ? [controls(order,action),
				table(['选择','制式',...(isScan ? ['PLMN'] : []),'PCI','信道','RSRP (dBm)','RSRQ (dB)'],rendered)] : []),
				...(raw.length ? [detail(isScan ? '原始扫描响应' : '模组原始响应',E('pre',{},C.text(raw.join('\n'))))] : []),
				...(!isScan && !rows.length && !raw.length ? [E('p',{},'未发现邻区')] : []));
		}
		return (data = [], lines = []) => {
			rows = data.slice();
			raw = lines;
			if (!rows.some(row => cellKey(row) === picked)) picked = '';
			draw();
		};
	}
	const paintScan = cellPicker(found,true), paintNeighbours = cellPicker(nearby,false);
	async function refresh(job) {
		scanJob = job || await methods.scanStatus();
		scan.textContent = scanResult(scanJob);
		const key = JSON.stringify([scanJob.state,scanJob.observed,scanJob.cells]);
		if (scanKey === key) return;
		scanKey = key;
		paintScan(scanJob.rows,scanJob.cells);
	}
	function liveCard() {
		const status = currentStatus() || {};
		const signal = (status.signals || []).filter(row => row.rsrp != null).slice(-1)[0] || {};
		const rat = {'NR5G-SA':'5G SA','NR5G-NSA':'5G NSA','LTE':'4G LTE'}[signal.technology] || status.technology;
		const band = signal.band ? (signal.technology?.startsWith('NR') ? 'n' : 'B')+signal.band : status.band;
		return E('section',{class:'c8-serving'},[
			E('div',{},[E('small',{},'当前驻网'),E('h3',{},C.text([rat,C.operators[status.operator] || status.operator].filter(Boolean))),
				E('p',{},C.text([band,signal.pci != null ? 'PCI '+signal.pci : '',
					signal.channel != null ? 'ARFCN '+signal.channel : ''].filter(Boolean))),
				status.stale ? Kit.badge('显示上次数据','warning') : '']),
			E('div',{},[E('strong',{},C.text(signal.rsrp == null ? null : signal.rsrp+' dBm')),
				E('p',{},C.text([signal.rsrq != null ? 'RSRQ '+signal.rsrq : '',
					signal.sinr != null ? 'SINR '+signal.sinr : ''].filter(Boolean)))])
		]);
	}
	const live = E('div',{},[liveCard()]);
	const submit = btn('锁定小区',async () => {
			const nrMode = tech.value === 'nr', p = integer(pci), c = integer(channel), b = nrMode ? integer(band) : 0;
			if (nrMode && !scs.value) throw new Error('请选择 NR 子载波间隔');
			const technology = tech.value, spacing = nrMode ? Number(scs.value) : 0;
			if (!await confirmRisk('锁定小区','将锁定 '+tech.options[tech.selectedIndex].text+' 小区 PCI '+p+'、信道 '+c+
				(nrMode ? '、n'+b+'、'+spacing+' kHz' : '')+'。蜂窝连接可能中断。')) return;
			reportLock(await call('cellLock',technology,p,c,spacing,b),'小区锁定');
	},true);
	const manual = detail('小区锁定',E('div',{},[
		field('制式',tech),field('PCI',pci),field('信道号（EARFCN / NR-ARFCN）',channel),scsField,bandField,controls(submit)
	]));
	const fromDashboard = /^#cell=(LTE|NR5G),(\d{1,7}),(\d{1,4})$/.exec(window.location.hash);
	if (fromDashboard) {
		const technology = fromDashboard[1], channel = Number(fromDashboard[2]), pci = Number(fromDashboard[3]);
		if (channel <= (technology === 'LTE' ? 262143 : 3279165) && pci <= (technology === 'LTE' ? 503 : 1007)) {
			stageCell({technology,channel,pci});
			manual.open = true;
			requestAnimationFrame(() => manual.scrollIntoView({block:'nearest'}));
		}
	}
	function updateLive() {
		live.replaceChildren(liveCard());
		const latest = currentStatus();
		if (latest.stale || !latest.neighbours_available || (neighbours && neighbours.observed >= latest.observed)) return;
		const changed = !neighbours || JSON.stringify(neighbours.rows) !== JSON.stringify(latest.neighbours);
		neighbours = {observed:latest.observed,rows:latest.neighbours};
		if (changed) {
			paintNeighbours(neighbours.rows);
			if (latest.neighbours_unparsed && !neighbours.rows.length) nearby.replaceChildren(E('p',{},'模组报告了未识别格式的邻区，可点击读取邻区查看原始响应。'));
		}
	}
	function readSettings() { return call('radioReadback').then(paintBands); }
	const readBands = btn('读取模组设置',readSettings,false);
	updateLive();
	return { refresh, readBands:readSettings,
		updateLive, element: E('div',{class:'c8-form'},[
		live,
		Kit.card('网络模式与频段',[
		E('p',{class:'c8-muted'},'选择模式后点击应用。频段锁定和小区锁定会让蜂窝连接短暂中断。'),
		modeButtons,field('数据漫游',roam),controls(readBands),bandReadbacks,field('LTE 频段',lte),field('NR SA 频段',nr),field('NR NSA 频段',nsa),
		E('p',{class:'c8-muted'},'频段用冒号分隔；留空不改动。输入 restore 仅恢复本页面首次修改前保存的频段列表。'),
		controls(btn('应用无线设置', async () => {
			if (!mode.value && !roam.value && !lte.value && !nr.value && !nsa.value) throw new Error('请先选择要更改的设置');
			const result = await call('radio',mode.value,roam.value,lte.value.trim(),nr.value.trim(),nsa.value.trim());
			if (result.radio && Object.keys(result.radio).length) {
				paintBands(result.radio);
				const pending = result.unverified || [];
				notice(pending.length ? '已下发设置，回读未确认：'+pending.map(k => prefNames[k]).join('、') :
					'已应用 '+result.applied+' 项，模组回读见上方。',pending.length ? 'warning' : undefined);
			} else notice('已下发 '+result.applied+' 项，模组设置回读暂不可用。','warning');
		},true,'更改网络模式、漫游或频段可能暂时中断蜂窝连接。'))]),
		Kit.card('小区扫描与锁定',[
		controls(btn('选择当前服务小区',() => {
			const signal = (currentStatus().signals || []).slice().reverse().find(row => row.pci != null && row.channel != null);
			if (currentStatus().stale || !signal) throw new Error('当前服务小区数据不可用');
			stageCell(signal);
			manual.open = true;
			pci.focus();
		},true),btn('读取邻区',async () => {
			neighbours = {observed:Math.floor(Date.now()/1000),...await call('cells',false)};
			paintNeighbours(neighbours.rows,neighbours.cells);
		},true),
			btn('扫描可用小区',async () => {
				await refresh(await call('cells',true));
			},true,'扫描可能暂时影响蜂窝连接。'),btn('导出基站 JSON',async () => {
				const s = currentStatus();
				await refresh();
				downloadJSON('c8-660-cells.json',{observed:s.observed,stale:s.stale,signals:s.signals,
					serving:s.serving,neighbours,scan:scanJob});
		},false)), nearby, scan, found, manual]),
		Kit.card('恢复选择',[
			lockState,persistence,
			controls(btn('解除全部小区锁定',async () => {
				reportLock(await call('cellLock','unlock',0,0,0,0),'解除锁定');
			},true,'模组将重新选择小区，蜂窝连接可能短暂中断。'),btn('恢复自动选网',async () => {
				const result = await call('resetRadio');
				mode.value = roam.value = lte.value = nr.value = nsa.value = '';
				paintModeButtons();
				paintBands(result.radio);
				const skipped = result.skipped_bands.map(k => prefNames[k]), pending = result.unverified.map(k => prefNames[k]);
				const warnings = [skipped.length ? '缺少原始列表，保留 '+skipped.join('、') : '',
					pending.length ? '回读未确认：'+pending.join('、') : ''].filter(Boolean);
				notice(warnings.length ? warnings.join('。') : '模组已确认自动选网、频段列表和小区解锁。',warnings.length ? 'warning' : undefined);
			},true,'解除 LTE / NR 小区锁，恢复自动网络模式和可读取的策略频段或首次备份的列表。连接可能短暂中断。'))
		])
	]) };
}
function smsPage(currentStatus) {
	const writable = !!L.hasViewPermission();
	const inbox = E('div',{class:'c8-chat-thread'}), conversations = E('nav',{class:'c8-chat-list','aria-label':'短信会话'});
	const toolbar = controls(), info = E('p',{role:'status'}), counts = E('span');
	const back = Kit.action('返回会话列表',() => { peer = null; draw(); });
	const layout = E('div',{class:'c8-chat-main'});
	const number = input('',{type:'tel',autocomplete:'off','aria-label':'收件号码',placeholder:'收件人：号码，如 10086 或 +86…'});
	const message = E('textarea',{rows:2,maxlength:1000,'aria-label':'短信内容',placeholder:'短信内容（Enter 发送，Shift+Enter 换行）'});
	const selected = new Set();
	const source = select([['','当前 SIM · 实时收件箱']], '');
	const composer = E('div',{class:'c8-chat-compose'});
	source.disabled = !writable;
	async function updateSources() {
		const {archives = []} = await call('smsArchives','');
		const value = source.value;
		source.replaceChildren(E('option',{value:''},'当前 SIM · 实时收件箱'),...archives.map(box =>
			E('option',{value:box.mailbox},C.text((C.slots[box.slot] || box.slot)+' · 本地归档 · '+box.count+' 条 · '+box.latest+' · '+box.mailbox.slice(0,6)))));
		source.value = value;
		if (value && source.value !== value) await changeSource();
	}
	async function changeSource() {
		const id = source.value, request = ++revision;
		rows = [];
		selected.clear();
		peer = pending = null;
		mailbox = number.value = message.value = '';
		managing = populated = false;
		lastRead = 0;
		composer.hidden = number.hidden = !!id;
		info.textContent = '';
		draw();
		if (id) {
			try {
				const result = await call('smsArchives',id);
				if (revision !== request) return;
				rows = result.messages || [];
				populated = true;
				info.textContent = '本地归档 · 查看记录不会切换 SIM。';
				draw();
			} catch (e) { if (revision === request) info.textContent = e.message; }
		} else {
			if (loading) await loading;
			if (revision === request) await refresh(true);
		}
	}
	source.addEventListener('change',changeSource);
	let peer = null, mailbox = '';
	let rows = [], managing = false, deleting = false, populated = false;
	let revision = 0, lastRead = 0, loading = null, lastSlot = currentStatus().active;
	number.disabled = message.disabled = !writable;
	function actions() {
		source.disabled = deleting || !writable;
		if (source.value) {
			toolbar.replaceChildren(btn('刷新归档',async () => { await updateSources(); if (source.value) await changeSource(); },true));
			return;
		}
		toolbar.replaceChildren(btn('刷新收件箱',() => refresh(true),true,undefined,() => deleting));
		if (mailbox) toolbar.append(btn('清空本地记录',async () => {
			const target = mailbox;
			if (!await confirmRisk('清空本地记录','清除当前卡的本地收发历史。SIM 上的短信仍可重新同步。') || target !== mailbox) return;
			await call('smsClearLocal',target);
			rows = rows.filter(row => !row.local_only);
			draw();
		},true,undefined,() => deleting || !!loading));
		const deletable = rows.filter(row => !row.local_only);
		if ((!deletable.length && !managing) || !writable) return;
		toolbar.append(btn(managing ? '完成' : '批量管理',() => {
			managing = !managing;
			selected.clear();
			draw();
		},true,undefined,() => deleting));
		if (!managing) return;
		toolbar.append(btn(selected.size && selected.size === deletable.length ? '取消全选' : '全选',() => {
			if (selected.size === deletable.length) selected.clear();
			else deletable.forEach(r => selected.add(r.token));
			draw();
		},true,undefined,() => deleting || !deletable.length),btn('删除所选',() => remove(rows.filter(r => selected.has(r.token)),true),
			true,undefined,() => deleting || !selected.size),E('span',{},'已选 '+selected.size+' 条'));
	}
	async function remove(items,batch) {
		if (!items.length || deleting) return;
		const before = revision;
		if (!await confirmRisk('删除短信','从当前 SIM 删除'+(batch ? '选中的 '+items.length+' 条短信' : '这条短信')+'？此操作无法撤销。') || before !== revision) return;
		deleting = true;
		const operation = ++revision;
		draw();
		try {
			if (loading) await loading;
			// Bound each RPC on a slow serial link. Overlapping multipart ranges stay
			// together so compacting SIM stores cannot shift a later batch's indices.
			const sorted = items.map(item => {
				const parts = item.indices || [item.index];
				return {item, high:Math.max(...parts), low:Math.min(...parts)};
			}).sort((a,b) => b.high-a.high);
			const batches = [];
			let chunk = [], lowest = Infinity, done = 0;
			for (const entry of sorted) {
				if (chunk.length >= 8 && entry.high < lowest) {
					batches.push(chunk);
					chunk = [];
					lowest = Infinity;
				}
				chunk.push({index:entry.item.index, token:entry.item.token});
				lowest = Math.min(lowest,entry.low);
			}
			batches.push(chunk);
			for (const targets of batches) {
				if (operation !== revision) throw new Error('卡槽已变化，已停止删除');
				info.textContent = '正在删除短信（'+done+'/'+items.length+'）';
				const result = batch ? await call('smsDeleteBatch',targets) : await call('smsDelete',targets[0].index,targets[0].token);
				for (const token of result.deleted || []) selected.delete(token);
				done += (result.deleted || []).length;
				if (result.warning) {
					notice('已确认删除 '+done+' 条。'+result.warning,'warning');
					break;
				}
			}
		} finally {
			deleting = false;
			lastRead = 0;
			if (loading) await loading;
			await refresh(true);
			draw();
		}
	}
	function draw() {
		const listScroll = conversations.scrollTop, threadScroll = inbox.scrollTop;
		const groups = new Map();
		for (const item of [...rows].sort((a,b) => String(b.date).localeCompare(String(a.date)) || b.index-a.index)) {
			const sender = item.number || '未知号码';
			if (!groups.has(sender)) groups.set(sender, []);
			groups.get(sender).push(item);
		}
		if (peer && !groups.has(peer)) peer = null;
		layout.classList.toggle('c8-chat-open',!!peer || managing);
		back.hidden = !peer || managing;
		counts.textContent = rows.length+' 条 · '+groups.size+' 个会话';
		conversations.replaceChildren(...Array.from(groups, ([sender,items]) =>
			E('button',{type:'button',class:'c8-chat-peer','aria-pressed':String(peer === sender),click:() => {
				peer = sender;
				number.value = items[0].number || '';
				inbox.scrollTop = 0;
				draw();
			}},[E('strong',{},C.text(sender)),E('span',{},C.text(items[0].message)),E('small',{},C.text(items[0].date))])));
		if (populated && !groups.size) conversations.textContent = '收件箱为空';
		const visible = managing ? Array.from(groups.values()).flat().filter(row => !row.local_only) : (groups.get(peer) || []).slice().reverse();
		inbox.replaceChildren(...visible.map(item => {
				const checkbox = E('input',{type:'checkbox','aria-label':'选择短信 '+item.index});
				checkbox.checked = selected.has(item.token);
				checkbox.disabled = deleting;
				checkbox.addEventListener('change',() => {
					if (checkbox.checked) selected.add(item.token); else selected.delete(item.token);
					actions();
				});
				return E('article',{class:'c8-sms'+(item.direction === 'sent' ? ' c8-chat-sent' : '')}, [
					...(managing ? [E('label',{},[checkbox,' 选择'])] : []),
					E('small',{},C.text([managing ? item.number : '',item.date,item.assembled ? '已合并 '+item.total+' 段' : item.total > 1 ? '分段 '+item.part+'/'+item.total : ''].filter(Boolean).join(' · '))),
					E('p',{class:'c8-message'},C.text(item.message)),
					...(managing || source.value ? [] : [controls(btn('回复',() => { number.value = item.number || ''; message.focus(); },true),
						...(item.local_only ? [] : [btn('删除',() => remove([item],false),true,undefined,() => deleting)]))])
				]);
		}));
		if (!visible.length) inbox.textContent = source.value ? '选择会话查看归档短信。' : '选择会话查看短信，或输入收件号码发送。';
		conversations.scrollTop = listScroll;
		inbox.scrollTop = threadScroll;
		actions();
	}
	async function refresh(force=false) {
		if (!writable || source.value || deleting || loading || (!force && Date.now()-lastRead < 30000)) return;
		const request = revision;
		lastRead = Date.now();
		if (!populated) info.textContent = '正在读取当前 SIM 收件箱…';
		loading = (async () => {
			try {
				const result = await call('smsList');
				if (request !== revision) return;
				const next = result.messages || [];
				const mailboxChanged = mailbox !== (result.mailbox || '');
				if (mailbox && mailboxChanged) {
					selected.clear();
					peer = null;
					number.value = message.value = '';
					pending = null;
				}
				mailbox = result.mailbox || '';
				const changed = !populated || next.length !== rows.length || next.some((r,i) => r.token !== rows[i].token);
				rows = next;
				populated = true;
				info.textContent = '';
				if (changed || mailboxChanged) {
					void updateSources().catch(() => {});
					const current = new Set(rows.map(r => r.token));
					for (const token of selected) if (!current.has(token)) selected.delete(token);
					draw();
				}
			} catch (e) {
				if (request === revision) info.textContent = (populated ? '上次读取的收件箱。' : '')+e.message+'，将自动重试。';
			}
		})();
		try { await loading; } finally { loading = null; }
	}
	const progress = E('p',{'aria-live':'polite'});
	let pending = null, job = {};
	function syncSlot(slot) {
		if (slot !== lastSlot) {
			if (source.value) { lastSlot = slot; return; }
			revision++;
			selected.clear();
			peer = null;
			mailbox = '';
			number.value = message.value = '';
			pending = null;
			managing = populated = false;
			rows = [];
			lastRead = 0;
			info.textContent = '';
			draw();
			lastSlot = slot;
		}
	}
	function setJob(value) {
		const completed = value?.state === 'sent' && (job.id !== value.id || job.state !== 'sent');
		job = value || {};
		const labels = {queued:'排队中',sending:'正在发送',sent:'已发送',failed:'发送失败',uncertain:'结果未知，请与收件方核实后再决定是否重发'};
		progress.textContent = job.state ? '最近发送：'+(labels[job.state] || job.state)+(job.error ? ' · '+job.error : '') : '';
		if (completed) void refresh(true);
	}
	if (writable) void updateSources().catch(e => notice(e.message,'warning'));
	actions();
	if (!writable) info.textContent = '需要短信管理权限才能读取当前 SIM 收件箱。';
	const send = btn('发送短信',async () => {
			if (source.value) return;
			const to = number.value.trim(), body = message.value;
			if (!/^\+?\d{3,15}$/.test(to) || !body.trim()) throw new Error('请填写收件号码和短信内容');
			if (Array.from(body).length > 500) throw new Error('短信最多 500 个字符');
			if (['queued','sending'].includes(job.state)) throw new Error('上一条短信仍在发送，请等待结果');
			const sender = currentStatus().active;
			const before = revision;
			if (!await confirmRisk('发送短信','从'+(C.slots[sender] || '当前 SIM')+'向 '+to+' 发送短信？') || sender !== currentStatus().active || before !== revision) return;
			if (!pending || pending.to !== to || pending.body !== body) {
				const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2,'0')).join('');
				pending = {to,body,id};
			}
			const result = await call('smsSend',to,body,pending.id);
			setJob(result.job);
			pending = null;
			if (message.value === body) message.value = '';
	},true);
	message.addEventListener('keydown',event => {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		send.click();
	});
	layout.append(conversations,E('div',{class:'c8-chat-detail'},[back,inbox]));
	composer.append(message,send);
	draw();
	return {setJob, syncSlot, refresh, element:E('div',{class:'c8-chat'}, [
		field('短信来源',source),counts,number,toolbar,info,layout,composer,progress
	])};
}
function wanView(data) {
	const w = data.wan || {};
	return E('div',{},[table(['当前出口','自动切换'],[[w.active,w.enabled ? '开启' : '关闭']]),
		table(['接口','设备','连接','探测'],Object.entries(w.health || {}).map(([name,x]) =>
			[name,x.device,x.up ? '已连接' : '未连接',x.healthy == null ? '等待探测' : x.healthy ? '可用' : '失败'])),
		E('p',{},C.text('最近通知结果：'+(data.notify?.last_result || '暂无')))]);
}
function nat6Panel(initial) {
	const writable = !!L.hasViewPermission();
	const checkbox = check(initial.enabled), info = E('p',{'aria-live':'polite'});
	let dirty = false, revision = 0;
	checkbox.disabled = !writable;
	checkbox.onchange = () => { dirty = true; };
	function show(state) {
		initial = state;
		info.textContent = state.error ? '无法读取状态：'+state.error :
			[state.active ? '规则已生效' : state.enabled ? '已启用，等待生效' : '已关闭',state.device,state.reason].filter(Boolean).join(' · ');
		if (!dirty && !state.error) checkbox.checked = state.enabled;
	}
	show(initial);
	async function refresh() {
		const before = revision;
		try {
			const current = await call('nat6Status');
			if (before === revision) show(current);
		} catch (e) { if (before === revision) show({error:e.message}); }
	}
	const save = btn('应用 IPv6 兼容设置',async () => {
		const enabled = checkbox.checked;
		if (initial.error && !dirty) throw new Error('请先选择要应用的设置');
		revision++;
		checkbox.disabled = true;
		try {
			const state = await call('setNat6',enabled);
			dirty = false;
			show(state);
		} finally { revision++; checkbox.disabled = !writable; }
	},true);
	return {refresh,element:Kit.card('蜂窝 IPv6', [
		field('蜂窝 IPv6 出站兼容（NAT66）',checkbox),
		E('p',{class:'c8-muted'},'使用当前运营商前缀的设备通过蜂窝上网时保留原生 IPv6 地址。开启后，使用历史前缀或本地唯一地址（ULA）等其他源地址的流量，经蜂窝出站时会转换为当前蜂窝 IPv6 地址。外网能否主动连接设备取决于运营商路由和入站防火墙规则。'),
		info,controls(save)
	])};
}
function notificationCard(data, options) {
	const cfg = data.settings || {}, fields = {}, clear = {};
	options = Object.assign({},cfg.forward_channels,options);
	const writable = L.hasViewPermission();
	const notify = check(cfg.notify_enabled), network = check(cfg.notify_network), quota = check(cfg.notify_quota);
	const status = E('p', {role:'status',class:'c8-muted'});
	function setting(key, label, type, fallback) {
		const value = options[key] ?? fallback ?? '';
		const el = type === 'check' ? check(value) : type === 'area' ? E('textarea',{rows:3}) :
			type === 'format' ? select([['json','JSON'],['form','URL 编码表单'],['text','纯文本']],value) :
			type === 'tls' ? select([['starttls','STARTTLS'],['tls','TLS']],value) :
			input(value,{type:type || 'text',autocomplete:'off'});
		if (type === 'area') el.value = value;
		fields[key] = el;
		return field(label,el);
	}
	function secret(key, label, configured) {
		const el = fields[key] = key === 'headers' ? E('textarea',{rows:2,autocomplete:'off'}) : input('',{type:'password',autocomplete:'new-password'});
		el.placeholder = configured ? '已保存，留空保留' : '';
		clear[key] = check(false);
		return E('div',{},[field(label,el),field('清除已保存的'+label,clear[key])]);
	}
	const ruleCard = Kit.card('转发规则',[
		field('转发新短信',notify),
		setting('template','消息模板','area','{text}\n-- {sender}, {time} ({device})'),
		E('small',{class:'c8-muted'},'{text} 正文 · {sender} 发件人 · {time} 时间 · {sim} 卡槽 · {device} 设备'),
		setting('allow','只转发这些发件人','area'),setting('deny','忽略这些发件人','area'),
		setting('keywords','正文含任一关键词','area'),
		E('small',{class:'c8-muted'},'每行一项，号码末尾 * 可匹配前缀。留空匹配全部，启用时跳过已有短信。')
	]);
	const webhook = Kit.card('HTTPS Webhook',[
		setting('webhook_on','向 Webhook 转发短信','check',true),
		secret('webhook','HTTPS Webhook 地址',cfg.webhook_configured),
		field('网络离线与恢复提醒',network),field('流量达额提醒',quota),
		setting('fmt','请求格式','format','json'),setting('body','自定义正文','area'),
		field('填入正文预设',select([
			['','选择服务'],['wecom','企业微信 / 钉钉'],['feishu','飞书'],['bark','Bark'],
			['pushplus','PushPlus'],['serverchan','Server 酱']
		],'')),
		secret('headers','附加请求头',options.headers_set),secret('secret','正文密钥',options.secret_set),
		setting('expect','成功回执（字段=值）'),setting('timeout','请求超时（秒）','number',10)
	]);
	const presets = {
		wecom:['{"msgtype":"text","text":{"content":"{message}"}}','errcode=0'],
		feishu:['{"msg_type":"text","content":{"text":"{message}"}}','code=0'],
		bark:['{"title":"{sender}","body":"{message}","group":"C8-660"}','code=200'],
		pushplus:['{"token":"{secret}","title":"{sender}","content":"{message}","template":"txt"}','code=200'],
		serverchan:['title={sender}&desp={message}','code=0','form']
	};
	const preset = webhook.querySelectorAll('select')[1];
	preset.setAttribute('aria-label','填入正文预设');
	preset.addEventListener('change',() => {
		const v = presets[preset.value];
		if (v) { fields.body.value = v[0]; fields.expect.value = v[1]; fields.fmt.value = v[2] || 'json'; }
		preset.value = '';
	});
	const telegram = Kit.card('Telegram',[
		setting('telegram','向 Telegram 转发','check'),secret('bot','Bot token',options.bot_set),
		setting('chat','Chat ID 或 @频道')
	]);
	const email = Kit.card('邮箱',[
		setting('email','向邮箱转发','check'),setting('host','SMTP 服务器'),setting('port','SMTP 端口','number',587),
		setting('tls','加密方式','tls','starttls'),setting('user','登录用户名'),secret('password','SMTP 密码',options.password_set),
		setting('sender','发件邮箱'),setting('recipient','收件邮箱')
	]);
	const sms = Kit.card('转发到手机',[
		setting('sms','通过接收卡发送短信','check'),setting('phone','收件手机号码'),
		E('small',{class:'c8-muted'},'按一条短信截取，运营商可能收取短信费用。')
	]);
	const test = btn('发送测试通知',async () => {
		status.textContent = (await call('queueForwardTest')).message;
	},true,'向已保存并启用的渠道发送测试消息。启用手机转发时会发送一条短信。');
	const save = btn('应用通知设置',async () => {
		const values = {}, removed = [];
		for (const [key,el] of Object.entries(fields)) {
			if (clear[key]?.checked && el.value) throw new Error('请输入新值或勾选清除，不能同时操作');
			if (key === 'webhook') continue;
			values[key] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? integer(el) : el.value;
			if (clear[key]?.checked) removed.push(key);
		}
		values.clear = removed;
		const r = await call('saveNotifications',notify.checked,fields.webhook.value.trim(),clear.webhook.checked,
			network.checked,quota.checked,values);
		const saved = r.forward || {};
		for (const [key,el] of Object.entries(clear)) {
			fields[key].value = ''; el.checked = false;
			fields[key].placeholder = (key === 'webhook' ? r.webhook_configured : saved[key+'_set']) ? '已保存，留空保留' : '';
		}
		status.textContent = '转发设置已保存。';
	},true);
	const form = E('div',{},[E('div',{class:'c8-forward-grid'},[ruleCard,webhook,telegram,email,sms]),controls(save,test),status]);
	if (!writable) for (const el of form.querySelectorAll('input,textarea,select')) el.disabled = true;
	return form;
}
function diagnosticsCard() {
	return Kit.card('诊断',[controls(btn('下载脱敏诊断 JSON',async () => {
		downloadJSON('c8-660-diagnostics.json',(await call('diagnostics')).report);
	},false))]);
}
function servicePage(data,nat6State) {
	const cfg = data.settings || {}, failover = check(cfg.failover), probe = input(cfg.probe || '1.1.1.1');
	const statuses = E('div',{},wanView(data));
	const nat6 = nat6Panel(nat6State);
	return {statuses,nat6, element:E('div',{class:'c8-form'},[
		nat6.element,
		Kit.card('接入监测', [
			statuses,field('有线 WAN / 蜂窝 IPv4 故障转移',failover), field('连通性探测 IPv4 地址',probe),
			controls(btn('应用接入监测设置',async () => {
				await call('saveFailover',failover.checked,probe.value.trim());
				notice('已保存接入监测设置。');
			},true))
		])
	])};
}
function modemSettings() {
	const imei = input('',{inputmode:'numeric',maxlength:15,autocomplete:'off'});
	const ims = select([['0','关闭'],['1','开启']],'0');
	const state = E('p',{role:'status'});
	let previous = {};
	async function read() {
		previous = {};
		imei.value = '';
		const identity = await call('modemIdentity');
		const platform = await call('platformInfo');
		previous = {imei:identity.imei, ims:(platform.ims || '').split(',')[0]};
		imei.value = previous.imei || '';
		ims.value = previous.ims;
		state.textContent = ['IMEI '+(previous.imei ? '已读取' : '未读到'), 'IMS '+({'0':'关闭','1':'开启','2':'运营商默认'}[previous.ims] || '未读到')].join(' · ');
	}
	async function apply(key,value) {
		if (!previous[key]) throw new Error('请先读取当前值');
		const result = await call('setModemField',key,previous[key],value);
		if (result.verified) {
			previous[key] = value;
			state.textContent = key.toUpperCase()+' 已由模组回读确认。';
		}
	}
	return Kit.card('RM520N-CN 模组设置',[controls(btn('读取 IMEI 和 IMS',read,true)),state,
		field('模组 IMEI（外置卡槽）',imei),controls(btn('写入 IMEI',() => apply('imei',imei.value),true,'此操作将修改模组持久保存的设备标识，可能影响网络注册。确认写入当前输入的 IMEI？')),
		field('IMS 注册配置',ims),controls(btn('应用 IMS 配置',() => apply('ims',ims.value),true,'此设置作用于整个模组，可能引起重新注册并影响语音服务。'))]);
}
function deviceInfo(s) {
	return Kit.card('模块与适配状态', [
		s.error ? E('p',{class:'c8-notice'},C.text(s.error)) :
			table(['项目','当前值'],[['设备型号',s.board],['模组型号',s.model],['模组固件',s.firmware],
				['数据接口',s.data_device],['USB 驱动',s.usb_driver],['USB 网络模式',s.usb_mode],['IMS 配置回读',s.ims],
				['模组采集时间',s.observed ? C.time(s.observed) : null]])
	]);
}

const titles = {
	sim:'双 SIM 卡',locks:'网络锁定',sms:'短信','sms-forward':'短信转发',
	device:'设备管理',settings:'适配设置',traffic:'流量统计',simcard:'SIM 卡设置'
};
const loaders = {
	settings:() => call('settings'),
	status:() => C.status(),
	extra:() => call('extrasStatus'),
	forward:() => L.hasViewPermission() ? call('forwardSettings') : Promise.resolve({}),
	nat6:() => call('nat6Status').catch(e => ({error:e.message})),
	redial:() => readRedialJob().catch(e => ({error:e.message})),
	platform:() => call('platformInfo').catch(e => ({error:e.message}))
};
const needs = {
	sim:['settings','status'],
	simcard:['settings','status'],
	locks:['status'],
	sms:['status','extra'],
	'sms-forward':['extra','forward'],
	device:['settings','status','redial','platform'],
	settings:['extra','nat6'],
	traffic:['extra']
};
function page(title, element) {
	C.styles();
	return Kit.panel(E('div',{class:'c8-panel'},[E('h2',{},C.text(title)),element]));
}
function readStatus(previous) {
	return C.status().catch(() => Object.assign({},previous,{stale:true,error:'状态刷新失败'}));
}
function pollEach(interval,...refresh) {
	poll.add(() => Promise.allSettled(refresh.map(fn => fn())),interval);
}
function refreshInterval() {
	return typeof C.pollInterval === 'function' ? L.resolveDefault(C.pollInterval(),10) : Promise.resolve(10);
}
async function renderRoute(route, data, interval) {
	let {status,extra} = data;
	let element;
	if (route === 'sim' || route === 'simcard' || route === 'device') {
		const sim = route === 'simcard' ? simProfiles(data.settings,status) : simPage(data.settings,status,data.redial,route);
		async function refresh() {
			const [value] = await Promise.allSettled([readStatus(status),sim.refreshSettings()]);
			if (value.status === 'fulfilled') status = value.value;
			sim.updateStatus(status);
		}
		if (route === 'device') {
			const platform = E('div',{},deviceInfo(data.platform));
			element = E('div',{},[platform,sim.element,...(L.hasViewPermission() && /RM520N-CN/i.test(data.platform.model || status.model) ? [modemSettings()] : []),diagnosticsCard()]);
			pollEach(interval,refresh,sim.refreshRedial,async () => platform.replaceChildren(deviceInfo(await loaders.platform())));
		} else {
			element = sim.element;
			pollEach(interval,refresh);
		}
	} else if (route === 'locks') {
		const radio = radioPage(() => status);
		element = radio.element;
		radio.readBands().catch(() => {});
		radio.refresh().catch(() => radio.refresh({state:'failed',error:'无法刷新扫描状态'}));
		pollEach(interval,async () => { status = await readStatus(status); radio.updateLive(); },
			() => radio.refresh().catch(() => radio.refresh({state:'failed',error:'无法刷新扫描状态'})));
	} else if (route === 'sms') {
		const sms = smsPage(() => status);
		element = sms.element;
		sms.setJob(extra.sms_job);
		sms.refresh(true);
		pollEach(interval,async () => {
			status = await readStatus(status);
			sms.syncSlot(status.active);
			if (!document.hidden) await sms.refresh();
		},async () => sms.setJob((await loaders.extra()).sms_job));
	} else if (route === 'sms-forward') {
		const outcome = E('p',{'role':'status'},'最近通知结果：'+(extra.notify?.last_result || '暂无'));
		const log = E('div');
		function updateLog(state) {
			const notify = state.notify || {};
			outcome.textContent = ['最近通知结果：'+(notify.last_result || '暂无'),
				notify.pending_sms != null ? '待投递短信 '+notify.pending_sms+' 条' : '',
				notify.pending_events ? '待发系统通知 '+notify.pending_events+' 条' : '',
				notify.retry_seconds ? '本次重试间隔 '+notify.retry_seconds+' 秒' : ''].filter(Boolean).join(' · ');
			const entries = (state.delivery_log || []).slice().reverse();
			log.replaceChildren(entries.length ? table(['时间','类型','渠道','结果'],entries.map(row =>
				[C.time(row.time),row.event === 'test' ? '测试' : '短信',({webhook:'Webhook',telegram:'Telegram',email:'邮箱',sms:'手机短信',rules:'规则'})[row.target || 'webhook'],row.result])) : E('p',{},'暂无投递记录'));
		}
		updateLog(extra);
		element = E('div',{class:'c8-form'},[notificationCard(extra,data.forward || {}),Kit.card('投递日志',[outcome,log,
			btn('清除投递日志',async () => { await call('clearForwardLog'); updateLog(await loaders.extra()); },
				true,'清除设备上保存的投递记录？队列会继续投递。')])]);
		pollEach(interval,async () => {
			updateLog(await loaders.extra());
		});
	} else if (route === 'settings') {
		const service = servicePage(extra,data.nat6);
		const adapter = await Adapter.form();
		element = E('div',{class:'c8-form'},[adapter,service.element]);
		pollEach(interval,async () => service.statuses.replaceChildren(wanView(await loaders.extra())),service.nat6.refresh);
	} else if (route === 'traffic') {
		const traffic = Traffic.page(extra,(...args) => call('saveTrafficPlan',...args),
			(...args) => call('saveTrafficPolicy',...args),(...args) => call('editTrafficUsage',...args));
		element = traffic.element;
		pollEach(interval,async () => traffic.refresh(await loaders.extra()));
	}
	return page(titles[route],element);
}
return baseclass.extend({
	page(route) {
		return view.extend({
			async load() {
				const [data,interval] = await Promise.all([
					Promise.all(needs[route].map(async key => [key,await loaders[key]()])),
					refreshInterval()
				]);
				return [Object.fromEntries(data),interval];
			},
			render([data,interval]) { return renderRoute(route,data,interval); },
			handleSaveApply:null, handleSave:null, handleReset:null
		});
	}
});
